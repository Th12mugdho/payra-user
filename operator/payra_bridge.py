#!/usr/bin/env python3
"""
Payra operations bridge

    Flight controller --MAVLink--> this program --+-- WebSocket :8765 --> pilot site, operator console, digital twin
    (radio, USB, UDP, TCP, or                     +-- HTTP :8080 -------> the pages, customer orders, theft alerts
     through Mission Planner)

It is a ground station in its own right: it speaks MAVLink to the drone exactly as Mission Planner or
QGroundControl do, and turns that into something a web page can use. What it adds for Payra:

  * ArduPilot (ArduCopter, what the airframe runs) and PX4 (what the Gazebo simulation runs).
  * A link through Mission Planner. Mission Planner keeps the radio; this bridge reads and writes the
    drone's MAVLink through Mission Planner's own web server (ws://127.0.0.1:56781/websocket/raw).
  * The pilot site: take-off, go-to, hover, land, return, flight modes, keyboard flying, and missions
    planned on the map, each uploaded, read back and checked before it may start. One pilot at a time
    holds control.
  * Deliveries, run from order to landing without anybody at the controls (class Dispatcher). Every
    restaurant keeps its own drones on a pad, so one order is two flights: restaurant -> customer (hover,
    lower the box, raise it), customer -> restaurant (land). The operator console watches, and steps in
    only after taking control.
  * The winch, on the RC channel the wiring guide gives it (channel 7, passed through to AUX1).
  * Anti-theft alerts, orders from the customer site, and the drone's position for a waiting customer.
  * A digital-twin interface: a twin connects like a page, follows the drone, and reports its own pose
    back, which the pilot site draws beside the real drone (see operator/README.md).

Start it:
    python payra_bridge.py                      look through Mission Planner if it is running, then on UDP 14550,
                                                TCP 5760 (SITL, the pretend drone) and every serial port
    python payra_bridge.py mp                   only through Mission Planner on this computer
    python payra_bridge.py COM5 57600           a telemetry radio on Windows
    python payra_bridge.py /dev/ttyACM0         Pixhawk on USB (Linux)
    python payra_bridge.py udp:14551            listen on another UDP port
    python payra_bridge.py tcp:127.0.0.1:5762   SITL's second port, leaving 5760 to Mission Planner
Then open http://localhost:8080/pilot/ . The operator key is printed below and kept in operator_token.txt.

Needs:  pip install pymavlink websockets pyserial
"""

import os
os.environ.setdefault("MAVLINK20", "1")

import argparse
import asyncio
import base64
import sys
import json
import math
import queue
import re
import secrets
import socket
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from pymavlink import mavutil
import websockets

for _stream in (sys.stdout, sys.stderr):              # a console that can't show a character must never
    try:                                                # stop the drone thread with an encoding error
        _stream.reconfigure(errors="replace")
    except Exception:
        pass

mav = mavutil.mavlink
HERE = Path(__file__).resolve().parent              # operator/
REPO = HERE.parent
VERSION = "2026.12.13"
FEATURES = ["delivery", "winch", "alerts", "orders", "pilot", "plan", "twin", "mission_planner"]


# ================================================================ settings
def parse_args():
    p = argparse.ArgumentParser(description="Payra operations bridge")
    p.add_argument("endpoints", nargs="*", help="where the drone is: mp[:HOST[:PORT]], COM5 [baud], /dev/ttyACM0, udp:14550, tcp:host:port")
    p.add_argument("--http-port", type=int, default=8080)
    p.add_argument("--ws-port", type=int, default=8765)
    p.add_argument("--host", default="0.0.0.0", help="address to listen on (127.0.0.1 = this computer only)")
    p.add_argument("--data", default=str(HERE / "data"), help="folder for orders and alerts")
    p.add_argument("--pad", metavar="LAT,LON", help="the drone's pad at its restaurant; default: where the drone is first seen on the ground")
    p.add_argument("--pad-radius", type=float, default=30.0, help="how far from the order's restaurant the drone may stand to start a delivery, m")
    p.add_argument("--cruise-alt", type=float, default=40.0, help="height between stops, m above take-off")
    p.add_argument("--hover-alt", type=float, default=10.0, help="height above the marker while the box is lowered, m")
    p.add_argument("--floor-height", type=float, default=3.2, help="metres per storey, to hover above a customer's roof")
    p.add_argument("--speed", type=float, default=8.0, help="cruise speed, m/s")
    p.add_argument("--winch-channel", type=int, default=7, help="RC channel wired to the winch")
    p.add_argument("--winch-pwm", default="1100,1500,1900", metavar="RAISE,HOLD,LOWER")
    p.add_argument("--load-seconds", type=float, default=40.0,
                   help="after this long the food is taken to be loaded, and the customer is called to the marker; "
                        "nobody checks the box. 0 = never: an operator in control sends each drone")
    p.add_argument("--nudge-speed", type=float, default=3.0, help="fastest keyboard flying, m/s")
    p.add_argument("--max-goto", type=float, default=2000.0, help="furthest a single 'fly here' may go, m")
    p.add_argument("--mav-sysid", type=int, default=255, help="this ground station's MAVLink system id (ArduPilot: SYSID_MYGCS)")
    p.add_argument("--mav-compid", type=int, default=191, help="this ground station's MAVLink component id (Mission Planner is 190)")
    p.add_argument("--new-token", action="store_true", help="make new operator and drone keys")
    return p.parse_args()


ARGS = parse_args()
DATA = Path(ARGS.data)
(DATA / "alerts").mkdir(parents=True, exist_ok=True)
WINCH_PWM = dict(zip(("raise", "hold", "lower"), (int(v) for v in ARGS.winch_pwm.split(","))))
MAX_ALT = 61.0                  # 200 ft above ground, the limit the project report works to
STALE = 3.0                     # heartbeat age after which commands are refused
LINK_TIMEOUT = 6.0              # no heartbeat this long -> look for the drone again
HANDOFF_WINDOW_S = 300         # once the food is loaded, the customer has this long to say "I'm at my marker"
CMD_MAX_AGE = 2.0               # a command older than this is dropped, never sent late
NUDGE_DEADMAN = 0.5             # keyboard flying stops this long after the last key report
STATE_HZ = 10
MAX_AUTH_FAILS = 5
MP_PORT = 56781                 # Mission Planner's built-in web server
NAN = float("nan")


def load_key(name, env):
    """A secret kept in a file next to this script (or taken from the environment)."""
    if os.environ.get(env, "").strip():
        return os.environ[env].strip(), env + " environment variable"
    path = HERE / name
    if path.exists() and not ARGS.new_token:
        key = path.read_text().strip()
        if key:
            return key, str(path)
    key = secrets.token_urlsafe(18)
    path.write_text(key + "\n")
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass
    return key, "new, saved to " + str(path)


TOKEN, TOKEN_FROM = load_key("operator_token.txt", "GCS_TOKEN")          # pilots and operators
DRONE_KEY, DRONE_KEY_FROM = load_key("drone_key.txt", "PAYRA_DRONE_KEY")  # the drone's own computer


# ================================================================ shared state
S = {   # what the pages see about the drone
    "lat": None, "lon": None, "alt_m": None, "alt_amsl": None, "heading_deg": None,
    "roll_deg": None, "pitch_deg": None, "yawrate_dps": None,
    "groundspeed_mps": None, "climb_mps": None, "vn": None, "ve": None, "vd": None, "throttle": None,
    "battery_pct": None, "voltage_v": None, "gps_fix": None, "satellites": None, "hdop": None, "rc_rssi": None,
    "mode": None, "armed": False, "flying": False, "landed": None,
    "home_lat": None, "home_lon": None, "wp_dist": None, "wp_bearing": None, "mission_seq": None,
    "tether_m": None, "tension_kg": None, "prearm": None,
}
V = {"sys": None, "comp": None, "hb": None, "autopilot": None, "custom_mode": None, "type": None, "firmware": None}
R = {"prearm_at": 0.0, "tether_at": 0.0, "tension_at": 0.0}
LINK = {"state": "searching", "label": None, "via": None}
PAD = {"lat": None, "lon": None, "source": None}                    # the drone's pad at its restaurant
WINCH = {"dir": None, "at": 0.0, "active": False, "release_at": 0.0}
CONTROL = {"ws": None, "id": None, "name": None, "since": None}     # the one pilot who may fly
PILOT = {"takeoff": None, "goto": None, "nudge_at": 0.0, "nudge_live": False}
TWIN = {"ws": None, "name": None, "viewer": None, "pose": None, "at": 0.0, "since": None, "controls": ()}
LOCK = threading.RLock()        # orders and alerts are touched from the MAVLink, HTTP and WebSocket threads

conn = None
loop = None
clients, operators = set(), set()
SESSIONS = {}                   # websocket -> short id
cmd_q = queue.Queue()

if ARGS.pad:
    try:
        la, lo = (float(v) for v in ARGS.pad.split(","))
        PAD.update(lat=la, lon=lo, source="set on the command line")
    except ValueError:
        raise SystemExit("--pad needs LAT,LON, for example --pad 23.774219,90.427462")


def is_px4():
    return V["autopilot"] == mav.MAV_AUTOPILOT_PX4


def ground_dist(lat1, lon1, lat2, lon2):
    """Metres between two points (equirectangular; fine over a few kilometres)."""
    x = math.radians(lon2 - lon1) * math.cos(math.radians((lat1 + lat2) / 2))
    y = math.radians(lat2 - lat1)
    return math.hypot(x, y) * 6371000.0


def num(v):
    """A finite number, or None."""
    return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) else None


def valid_point(lat, lon):
    return lat is not None and lon is not None and abs(lat) <= 90 and abs(lon) <= 180 and not (lat == 0 and lon == 0)


# ================================================================ talking to the pages
async def broadcast(text, operators_only=False):
    """Push to every page at once, waiting for none of them. Sending to each in turn and waiting would let
    one stalled page (a phone on bad Wi-Fi, a frozen tab) freeze the live view for everybody; a page that
    stops reading is dropped instead by the WebSocket keep-alive, about 40 s later."""
    websockets.broadcast(list(operators if operators_only else clients), text)


def emit(obj, operators_only=False):
    """Send an object to the pages from any thread."""
    if loop is None:
        return
    try:
        asyncio.run_coroutine_threadsafe(broadcast(json.dumps(obj, allow_nan=False), operators_only), loop)
    except Exception as e:
        print("[WS ERROR]", e)


def note(text, level="info", operators_only=False):
    print(f"[{level.upper()}] {text}")
    emit({"type": "text", "level": level, "text": text, "t": time.time()}, operators_only)


COPTER_PILOT_MODES = ["LOITER", "POSHOLD", "ALT_HOLD", "GUIDED", "AUTO", "BRAKE", "RTL", "SMART_RTL", "LAND"]
COPTER_MODE_NUMS = {"STABILIZE": 0, "ALT_HOLD": 2, "AUTO": 3, "GUIDED": 4, "LOITER": 5, "RTL": 6, "LAND": 9,
                    "POSHOLD": 16, "BRAKE": 17, "SMART_RTL": 21}
PX4_PILOT_MODES = {"Position": (3, 0), "Altitude": (2, 0), "Hold": (4, 3), "Mission": (4, 4), "Return": (4, 5), "Land": (4, 6)}
FRAMES = {mav.MAV_TYPE_QUADROTOR: "Quadcopter", mav.MAV_TYPE_HEXAROTOR: "Hexacopter", mav.MAV_TYPE_OCTOROTOR: "Octocopter",
          mav.MAV_TYPE_TRICOPTER: "Tricopter", mav.MAV_TYPE_HELICOPTER: "Helicopter", mav.MAV_TYPE_FIXED_WING: "Plane"}


def twin_view(now):
    if TWIN["ws"] is None:
        return None
    out = {"name": TWIN["name"], "viewer": TWIN["viewer"], "since": TWIN["since"], "controls": list(TWIN["controls"]),
           "age": round(now - TWIN["at"], 1) if TWIN["at"] else None}
    p = TWIN["pose"]
    if p:
        out.update(p)
        if S["lat"] is not None and p.get("lat") is not None:
            flat = ground_dist(S["lat"], S["lon"], p["lat"], p["lon"])
            dz = (p.get("alt_m") or 0) - (S["alt_m"] or 0)
            out["divergence_m"] = round(math.hypot(flat, dz), 1)
    return out


def snapshot():
    now = time.time()
    st = dict(S)
    if st["prearm"] and (S["armed"] or now - R["prearm_at"] > 30):
        st["prearm"] = None
    st.update(type="state", hb_age=None if V["hb"] is None else round(now - V["hb"], 1),
              autopilot={mav.MAV_AUTOPILOT_PX4: "PX4", mav.MAV_AUTOPILOT_ARDUPILOTMEGA: "ArduPilot"}.get(V["autopilot"]),
              vehicle={"sysid": V["sys"], "frame": FRAMES.get(V["type"]), "firmware": V["firmware"]},
              modes=list(PX4_PILOT_MODES) if is_px4() else COPTER_PILOT_MODES,
              link=dict(LINK), pad=dict(PAD), winch=WINCH["dir"] if now - WINCH["at"] < 0.7 else None,
              control={k: CONTROL[k] for k in ("id", "name", "since")} if CONTROL["id"] else None,
              twin=twin_view(now), auto=AUTO.view(), t=round(now, 2))
    return st


def public_drone():
    """What a waiting customer may see: where the drone is, nothing else."""
    if V["hb"] is None or time.time() - V["hb"] > LINK_TIMEOUT or S["lat"] is None:
        return None
    return {k: S[k] for k in ("lat", "lon", "alt_m", "heading_deg", "groundspeed_mps", "flying", "tether_m")}


# ================================================================ MAVLink out
def send_cmd(command, *params):
    if conn is None or V["sys"] is None:
        return
    p = (list(params) + [0] * 7)[:7]
    try:
        conn.mav.command_long_send(V["sys"], V["comp"], command, 0, *p)
    except Exception as e:
        print("[MAVLINK TX ERROR]", e)


PX4_MODES = {"hold": (4, 3), "mission": (4, 4), "rtl": (4, 5), "land": (4, 6)}
COPTER_MODES = {"hold": 17, "mission": 3, "rtl": 6, "land": 9, "guided": 4}      # BRAKE, AUTO, RTL, LAND, GUIDED
PX4_MAIN = {1: "Manual", 2: "Altitude", 3: "Position", 5: "Acro", 6: "Offboard", 7: "Stabilized"}
PX4_AUTO = {1: "Ready", 2: "Takeoff", 3: "Hold", 4: "Mission", 5: "Return", 6: "Land"}


def set_mode(name):
    """hold | mission | rtl | land | guided, in whichever autopilot's own numbering."""
    if is_px4():
        if name == "guided":
            name = "hold"
        main, sub = PX4_MODES[name]
        send_cmd(mav.MAV_CMD_DO_SET_MODE, 1, main, sub)
    else:
        send_cmd(mav.MAV_CMD_DO_SET_MODE, 1, COPTER_MODES[name])


def mode_is(name):
    m = (S["mode"] or "").upper()
    return m in {"hold": ("HOLD", "BRAKE", "LOITER"), "mission": ("MISSION", "AUTO"),
                 "guided": ("GUIDED",), "land": ("LAND",), "rtl": ("RETURN", "RTL", "SMART_RTL")}[name]


def request_streams():
    """Ask for the telemetry the pages need. Both forms are sent; each autopilot honours one."""
    try:
        conn.mav.request_data_stream_send(V["sys"], V["comp"], mav.MAV_DATA_STREAM_ALL, 4, 1)
    except Exception:
        pass
    for msg_id, hz in ((1, 2), (24, 2), (30, 10), (33, 5), (42, 2), (62, 2), (65, 2), (74, 5), (242, 1), (245, 2)):
        send_cmd(mav.MAV_CMD_SET_MESSAGE_INTERVAL, msg_id, int(1_000_000 / hz))
    send_cmd(mav.MAV_CMD_REQUEST_MESSAGE, mav.MAVLINK_MSG_ID_AUTOPILOT_VERSION)


def guided_target(lat, lon, alt):
    """ArduCopter GUIDED: fly to a point, alt above home."""
    conn.mav.set_position_target_global_int_send(0, V["sys"], V["comp"], mav.MAV_FRAME_GLOBAL_RELATIVE_ALT_INT,
                                                 0b0000_1101_1111_1000, int(round(lat * 1e7)), int(round(lon * 1e7)), alt,
                                                 0, 0, 0, 0, 0, 0, 0, 0)


def send_velocity(fwd, right, down, yaw_rate_deg):
    """ArduCopter GUIDED: velocity in the drone's own frame (forward, right, down) and a yaw rate."""
    conn.mav.set_position_target_local_ned_send(0, V["sys"], V["comp"], mav.MAV_FRAME_BODY_OFFSET_NED,
                                                0b0000_0101_1100_0111, 0, 0, 0, fwd, right, down, 0, 0, 0, 0,
                                                math.radians(yaw_rate_deg))


def px4_reposition(lat, lon, alt):
    """PX4: fly to a point and hold there (DO_REPOSITION, altitude above sea level)."""
    amsl = (S["alt_amsl"] - S["alt_m"] + alt) if S["alt_amsl"] is not None and S["alt_m"] is not None else alt
    conn.mav.command_int_send(V["sys"], V["comp"], mav.MAV_FRAME_GLOBAL, mav.MAV_CMD_DO_REPOSITION, 0, 0,
                              -1, 1, 0, NAN, int(round(lat * 1e7)), int(round(lon * 1e7)), amsl)


# ================================================================ MAVLink in
def update_flying():
    if S["landed"] is not None:
        S["flying"] = bool(S["armed"]) and S["landed"] in (2, 3, 4)
    else:
        S["flying"] = bool(S["armed"]) and (S["alt_m"] or 0) > 1.0


def for_us(m):
    """Mission replies and acknowledgements are addressed. Through Mission Planner we also hear the ones
    meant for Mission Planner itself; those must not be taken for ours."""
    ts, tc = getattr(m, "target_system", 0), getattr(m, "target_component", 0)
    return (ts in (0, ARGS.mav_sysid)) and (tc in (0, ARGS.mav_compid))


def handle(m):
    t = m.get_type()
    if t == "BAD_DATA":
        return
    now = time.time()
    src, comp = m.get_srcSystem(), m.get_srcComponent()

    if t == "HEARTBEAT":
        if m.type in (mav.MAV_TYPE_GCS, mav.MAV_TYPE_ONBOARD_CONTROLLER) or m.autopilot == mav.MAV_AUTOPILOT_INVALID:
            return                                  # another ground station or a companion: not the vehicle
        if V["sys"] is None:
            V.update(sys=src, comp=comp, type=m.type)
            print(f"[VEHICLE] system {src}, autopilot {'PX4' if m.autopilot == mav.MAV_AUTOPILOT_PX4 else 'ArduPilot'}")
        if src != V["sys"] or comp != V["comp"]:
            return
        fresh = V["hb"] is None or now - V["hb"] > 3
        V.update(hb=now, autopilot=m.autopilot, custom_mode=m.custom_mode, type=m.type)
        if fresh:
            request_streams()
            MISSION.on_link(now)
        S["armed"] = bool(m.base_mode & mav.MAV_MODE_FLAG_SAFETY_ARMED)
        if is_px4():
            main, sub = (m.custom_mode >> 16) & 0xFF, (m.custom_mode >> 24) & 0xFF
            S["mode"] = PX4_AUTO.get(sub, "Auto") if main == 4 else PX4_MAIN.get(main, "Unknown")
        else:
            try:
                S["mode"] = mavutil.mode_string_v10(m)
            except Exception:
                S["mode"] = "Unknown"
        update_flying()
        return

    if V["sys"] is None or src != V["sys"]:
        return

    # The ESP32 (winch, load cell) and the Raspberry Pi (camera) are other components of the same
    # system. Their texts and named values are heard too; everything else must come from the autopilot.
    if t == "STATUSTEXT":
        text = str(m.text).strip("\x00").strip()
        if re.search(r"payra[ :_-]*(theft|tether cut|rope cut)", text, re.I):
            ALERTS.add({"kind": "tether_pull", "note": text, "source": "MAVLink text from the drone"})
        if re.match(r"(pre-?arm|arm:)", text, re.I):
            S["prearm"], R["prearm_at"] = text, now
        fw = re.match(r"(ArduCopter|ArduPlane|PX4)\s+V?([0-9.]+)", text)
        if fw:
            V["firmware"] = f"{fw.group(1)} {fw.group(2)}"
        note(text, "critical" if m.severity <= 3 else "warn" if m.severity == 4 else "info")
        return
    if t == "NAMED_VALUE_FLOAT":
        name = m.name.strip("\x00").lower() if isinstance(m.name, str) else bytes(m.name).decode("ascii", "ignore").strip("\x00").lower()
        if name == "tether":
            S["tether_m"], R["tether_at"] = round(float(m.value), 2), now
        elif name == "tension":
            S["tension_kg"], R["tension_at"] = round(float(m.value), 2), now
        return
    if comp != V["comp"]:
        return

    if t in MISSION_MSGS:
        if t in ("MISSION_CURRENT", "MISSION_ITEM_REACHED") or for_us(m):
            MISSION.handle(m, now)
        if t == "MISSION_CURRENT":
            S["mission_seq"] = m.seq
    elif t == "GLOBAL_POSITION_INT":
        if m.lat or m.lon:
            S["lat"], S["lon"] = m.lat / 1e7, m.lon / 1e7
        S["alt_m"], S["alt_amsl"] = m.relative_alt / 1000.0, m.alt / 1000.0
        S["vn"], S["ve"], S["vd"] = m.vx / 100.0, m.vy / 100.0, m.vz / 100.0
        if m.hdg != 65535:
            S["heading_deg"] = m.hdg / 100.0
        update_flying()
        if PAD["lat"] is None and S["lat"] is not None and not S["flying"]:
            PAD.update(lat=S["lat"], lon=S["lon"], source="where the drone was first seen on the ground")
            note(f"The drone's pad is where it stands: {S['lat']:.6f}, {S['lon']:.6f}")
    elif t == "ATTITUDE":
        if all(math.isfinite(v) for v in (m.roll, m.pitch, m.yaw)):
            S["roll_deg"], S["pitch_deg"] = round(math.degrees(m.roll), 2), round(math.degrees(m.pitch), 2)
            S["heading_deg"] = round(math.degrees(m.yaw) % 360.0, 2)
            S["yawrate_dps"] = round(math.degrees(m.yawspeed), 1)
    elif t == "VFR_HUD":
        S["groundspeed_mps"], S["climb_mps"], S["throttle"] = round(m.groundspeed, 1), round(m.climb, 2), m.throttle
    elif t == "SYS_STATUS":
        if m.battery_remaining >= 0:
            S["battery_pct"] = m.battery_remaining
        if m.voltage_battery != 65535:
            S["voltage_v"] = m.voltage_battery / 1000.0
    elif t == "GPS_RAW_INT":
        S["gps_fix"] = m.fix_type
        S["satellites"] = m.satellites_visible if m.satellites_visible != 255 else None
        S["hdop"] = m.eph / 100.0 if m.eph != 65535 else None
    elif t == "RC_CHANNELS":
        raw = m.rssi                                 # MAVLink says 0-254; PX4 sends its 0-100 % unscaled
        S["rc_rssi"] = None if raw == 255 else (raw if is_px4() and raw <= 100 else round(raw / 254 * 100))
    elif t == "NAV_CONTROLLER_OUTPUT":
        S["wp_dist"], S["wp_bearing"] = m.wp_dist, m.target_bearing % 360
    elif t == "EXTENDED_SYS_STATE":
        S["landed"] = m.landed_state or None
        update_flying()
    elif t == "HOME_POSITION":
        if m.latitude or m.longitude:
            S["home_lat"], S["home_lon"] = m.latitude / 1e7, m.longitude / 1e7
    elif t == "AUTOPILOT_VERSION":
        v = m.flight_sw_version
        name = "PX4" if is_px4() else {mav.MAV_TYPE_FIXED_WING: "ArduPlane"}.get(V["type"], "ArduCopter")
        V["firmware"] = f"{name} {(v >> 24) & 0xFF}.{(v >> 16) & 0xFF}.{(v >> 8) & 0xFF}"
    elif t == "COMMAND_ACK":
        if not for_us(m):
            return
        emit({"type": "ack", "command": m.command, "result": m.result}, operators_only=True)
        MISSION.on_ack(m, now)
        if m.result not in (0, 5) and m.command in (mav.MAV_CMD_NAV_TAKEOFF, mav.MAV_CMD_DO_SET_MODE, mav.MAV_CMD_COMPONENT_ARM_DISARM,
                                                    mav.MAV_CMD_DO_REPOSITION):
            what = {mav.MAV_CMD_NAV_TAKEOFF: "take-off", mav.MAV_CMD_DO_SET_MODE: "mode change",
                    mav.MAV_CMD_COMPONENT_ARM_DISARM: "arming", mav.MAV_CMD_DO_REPOSITION: "go-to"}[m.command]
            note(f"The drone refused the {what}" + (f": {S['prearm']}" if S["prearm"] else "."), "warn")


# ================================================================ commands from the pages
SAFETY = {"hold", "hover", "land", "rtl"}                       # any operator, even while another pilot has control
PILOT_ONLY = {"takeoff", "goto", "nudge", "mode", "speed", "arm"}   # only the pilot who holds control
DELIVERY = {"order_stage", "flight_send", "flight_upload", "flight_start", "flight_pause", "flight_resume", "flight_clear",
            "auto_pause", "auto_resume"}                         # stepping into a delivery: only whoever holds control
TAKES_OVER = {"goto", "nudge", "mode", "hold", "hover", "land", "rtl", "winch"}   # by hand, these stop the automatic delivery


def run_command(item):
    queued_at, c, sid = item
    key = c.get("cmd")
    now = time.time()
    if key != "nudge" and now - queued_at > CMD_MAX_AGE:
        return note(f"'{key}' was not sent: it waited too long", "warn", True)
    if key == "nudge" and now - queued_at > 0.3:
        return                                       # a late stick movement is worse than none

    if key == "alert_ack":
        return ALERTS.acknowledge(str(c.get("id")))

    holder = CONTROL["id"]
    if key in PILOT_ONLY | DELIVERY and holder != sid:
        return note("Take control first." if not holder else f"{CONTROL['name']} has control.", "warn", True)
    if key not in SAFETY and holder and holder != sid:
        return note(f"{CONTROL['name']} has control.", "warn", True)
    if key in SAFETY and holder and holder != sid:
        note(f"'{key}' sent by another operator while {CONTROL['name']} has control.", "warn")
    if key == "order_stage":                         # the stages follow the drone; a person can only cancel
        return cancel_order(str(c.get("id"))) if c.get("stage") == "cancelled" else \
            note("The delivery moves through its steps by itself; an operator can only cancel it.", "warn", True)

    if V["hb"] is None or now - V["hb"] > STALE:
        return note(f"'{key}' refused: no contact with the drone", "warn", True)
    armed, flying = S["armed"], S["flying"]

    if key in TAKES_OVER and flying and ORDERS.active():
        AUTO.pause(f"{CONTROL['name'] if holder == sid else 'An operator'} took over ({key}).")
    if key == "flight_send":
        return AUTO.send(str(c.get("order")), str(c.get("leg")), now)
    if key == "auto_pause":
        if MISSION.state == "running" and MISSION.leg != "plan":
            MISSION.command("flight_pause", c, now, sid)
        return AUTO.pause(f"{CONTROL['name']} paused it.")
    if key == "auto_resume":
        return AUTO.resume(now)
    if key in ("flight_start", "flight_resume"):
        AUTO.paused = None

    if key in ("flight_upload", "flight_start", "flight_pause", "flight_resume", "flight_clear",
               "plan_upload", "plan_download", "mission_clear"):
        return MISSION.command(key, c, now, sid)
    if key == "winch":
        direction = c.get("dir")
        if direction not in ("lower", "raise", "hold"):
            return
        if not drive_winch(direction, now):
            note("The winch is driven through an RC channel, which this bridge only does on ArduPilot", "warn", True)
        return
    if key == "takeoff":
        return pilot_takeoff(c, now)
    if key == "goto":
        return pilot_goto(c, now)
    if key == "hover":
        if not flying:
            return note("Hover is for a drone in the air", "warn", True)
        PILOT["takeoff"] = None
        if is_px4():
            return set_mode("hold")
        set_mode("guided")
        PILOT["goto"] = {"lat": S["lat"], "lon": S["lon"], "alt": S["alt_m"], "at": now, "label": "hover"}
        return
    if key == "nudge":
        return pilot_nudge(c, now)
    if key == "mode":
        return pilot_mode(str(c.get("mode", "")))
    if key == "speed":
        v = num(c.get("mps"))
        if v is None or not 1 <= v <= 15:
            return note("Speed must be between 1 and 15 m/s", "warn", True)
        return send_cmd(mav.MAV_CMD_DO_CHANGE_SPEED, 1, v, -1)
    if key == "arm" and not armed:
        if (S["gps_fix"] or 0) < 3:
            return note("Arming refused: no 3D GPS fix yet", "warn", True)
        if not is_px4():
            set_mode("guided")                      # ArduCopter arms from GUIDED without an RC transmitter
        send_cmd(mav.MAV_CMD_COMPONENT_ARM_DISARM, 1)
    elif key == "disarm" and armed and not flying:
        send_cmd(mav.MAV_CMD_COMPONENT_ARM_DISARM, 0)
    elif key == "hold" and flying:
        set_mode("hold")
    elif key == "land" and flying:
        PILOT["takeoff"] = PILOT["goto"] = None
        set_mode("land")
    elif key == "rtl" and flying:
        PILOT["takeoff"] = PILOT["goto"] = None
        set_mode("rtl")
    else:
        note(f"'{key}' refused in the drone's present state", "warn", True)


def pilot_takeoff(c, now):
    alt = num(c.get("alt"))
    if alt is None or not 2 <= alt <= MAX_ALT:
        return note(f"Take-off height must be between 2 and {MAX_ALT:.0f} m", "warn", True)
    if S["flying"]:
        return note("The drone is already in the air", "warn", True)
    if (S["gps_fix"] or 0) < 3:
        return note("Take-off refused: no 3D GPS fix yet", "warn", True)
    if MISSION.state in ("uploading", "verifying", "starting", "running"):
        return note("A flight is in progress", "warn", True)
    PILOT["takeoff"] = {"alt": alt, "step": "arm" if is_px4() or mode_is("guided") else "mode", "at": now, "deadline": now + 15}
    if PILOT["takeoff"]["step"] == "mode":
        set_mode("guided")
    note(f"Taking off to {alt:.0f} m", "info")


def pilot_goto(c, now):
    lat, lon, alt = num(c.get("lat")), num(c.get("lon")), num(c.get("alt"))
    if not valid_point(lat, lon):
        return note("That point isn't a valid position", "warn", True)
    if not S["flying"]:
        return note("'Fly here' needs the drone in the air. Take off first.", "warn", True)
    alt = alt if alt is not None else (S["alt_m"] or 10.0)
    if not 3 <= alt <= MAX_ALT:
        return note(f"Height must be between 3 and {MAX_ALT:.0f} m", "warn", True)
    d = ground_dist(S["lat"], S["lon"], lat, lon)
    if d > ARGS.max_goto:
        return note(f"That point is {d:.0f} m away; 'fly here' goes at most {ARGS.max_goto:.0f} m. Plan a mission instead.", "warn", True)
    PILOT["takeoff"] = None
    if is_px4():
        return px4_reposition(lat, lon, alt)
    if mode_is("guided"):
        return guided_target(lat, lon, alt)
    set_mode("guided")
    PILOT["goto"] = {"lat": lat, "lon": lon, "alt": alt, "at": now, "label": "go-to"}


def pilot_nudge(c, now):
    if is_px4():
        return note("Keyboard flying needs ArduPilot. On PX4 use 'Fly here', or the RC transmitter.", "warn", True)
    if not S["flying"]:
        return
    lim = ARGS.nudge_speed
    fwd, right = (max(-lim, min(lim, num(c.get(k)) or 0.0)) for k in ("fwd", "right"))
    down = max(-1.5, min(1.5, num(c.get("down")) or 0.0))
    yaw = max(-45.0, min(45.0, num(c.get("yaw")) or 0.0))
    if down > 0 and (S["alt_m"] or 0) < 3:
        down = 0.0                                   # keyboard flying never brings it below 3 m; land with Land
    if (S["alt_m"] or 0) >= MAX_ALT - 0.5 and down < 0:
        down = 0.0
    if not mode_is("guided"):
        set_mode("guided")                           # the first few reports are ignored until the mode changes
    PILOT["takeoff"] = PILOT["goto"] = None
    send_velocity(fwd, right, down, yaw)
    PILOT["nudge_at"] = now
    PILOT["nudge_live"] = any((fwd, right, down, yaw))


def pilot_mode(name):
    if is_px4():
        pair = PX4_PILOT_MODES.get(name)
        if not pair:
            return note(f"Mode '{name}' isn't offered for PX4 here", "warn", True)
        return send_cmd(mav.MAV_CMD_DO_SET_MODE, 1, *pair)
    if name not in COPTER_PILOT_MODES:
        return note(f"Mode '{name}' isn't offered here", "warn", True)
    if name == "AUTO" and MISSION.state not in ("ready", "running", "paused"):
        note("Switching to AUTO flies whatever mission is on the drone. Upload one from the planner first.", "warn", True)
    send_cmd(mav.MAV_CMD_DO_SET_MODE, 1, COPTER_MODE_NUMS[name])


def pilot_tick(now):
    """Sequences that take more than one message: take-off, 'fly here' after a mode change, the dead man."""
    t = PILOT["takeoff"]
    if t:
        if now > t["deadline"]:
            PILOT["takeoff"] = None
            note("The take-off didn't happen. Check the drone's messages.", "warn")
        elif t["step"] == "mode" and (mode_is("guided") or now - t["at"] > 2):
            send_cmd(mav.MAV_CMD_COMPONENT_ARM_DISARM, 1)
            t.update(step="arm", at=now)
        elif t["step"] == "arm" and not S["armed"] and now - t["at"] > 2:
            send_cmd(mav.MAV_CMD_COMPONENT_ARM_DISARM, 1)
            t["at"] = now
        elif t["step"] == "arm" and S["armed"]:
            if is_px4():
                amsl = (S["alt_amsl"] - (S["alt_m"] or 0) + t["alt"]) if S["alt_amsl"] is not None else NAN
                send_cmd(mav.MAV_CMD_NAV_TAKEOFF, NAN, 0, 0, NAN, NAN, NAN, amsl)
            else:
                send_cmd(mav.MAV_CMD_NAV_TAKEOFF, 0, 0, 0, 0, 0, 0, t["alt"])
            t.update(step="climb", at=now)
        elif t["step"] == "climb":
            if (S["alt_m"] or 0) >= t["alt"] * 0.9:
                PILOT["takeoff"] = None
                note(f"Holding at {S['alt_m']:.0f} m", "ok")
            elif now - t["at"] > 3 and (S["alt_m"] or 0) < 0.5:
                if not is_px4():
                    send_cmd(mav.MAV_CMD_NAV_TAKEOFF, 0, 0, 0, 0, 0, 0, t["alt"])
                t["at"] = now
    g = PILOT["goto"]
    if g:
        if mode_is("guided"):
            guided_target(g["lat"], g["lon"], g["alt"])
            PILOT["goto"] = None
        elif now - g["at"] > 3:
            PILOT["goto"] = None
            note(f"The drone didn't switch to GUIDED, so the {g['label']} wasn't sent.", "warn")
    if PILOT["nudge_live"] and now - PILOT["nudge_at"] > NUDGE_DEADMAN:
        send_velocity(0, 0, 0, 0)                    # keys let go, or the pilot's page went quiet: stop
        PILOT["nudge_live"] = False


def cancel_order(order_id):
    """An operator in control calls an order off. Not while the drone is in the air with it."""
    o = ORDERS.get(order_id)
    if not o or o["stage"] in CLOSED:
        return note("That order is already closed", "warn", True)
    if o["stage"] in IN_FLIGHT and S["flying"]:
        return note("The drone is in the air with that order. Bring it back first.", "warn", True)
    ORDERS.set_stage(order_id, "cancelled", by="operator")


def drive_winch(direction, now):
    """lower | raise | hold. The winch runs for 0.6 s per call, so whoever drives it keeps calling, and it
    stops by itself when they don't. False when this drone's winch can't be driven from here."""
    sim_winch = twin_send({"type": "twin_winch", "dir": direction}) if "winch" in TWIN["controls"] else False
    if is_px4():
        if sim_winch:                                   # the Gazebo simulation: its winch plugin takes the command
            WINCH.update(dir=direction, at=now)
        return sim_winch
    WINCH.update(dir=direction, at=now, active=True)
    return True


def winch_tick(now):
    """Hold-to-run: the winch moves only while fresh commands keep arriving, from a page or the dispatcher."""
    if not WINCH["active"] or conn is None or V["sys"] is None:
        return
    chans = [65535] * 8                              # 65535 = leave this channel alone
    if now - WINCH["at"] < 0.6 and WINCH["dir"] in ("lower", "raise"):
        chans[ARGS.winch_channel - 1] = WINCH_PWM[WINCH["dir"]]
        WINCH["release_at"] = now + 0.6
    elif now < WINCH["release_at"]:
        chans[ARGS.winch_channel - 1] = WINCH_PWM["hold"]     # stop first, then hand the channel back
    else:
        chans[ARGS.winch_channel - 1] = 0                     # 0 = give the channel back to the RC transmitter
        WINCH.update(active=False, dir=None)
    try:
        conn.mav.rc_channels_override_send(V["sys"], V["comp"], *chans)
    except Exception as e:
        print("[WINCH ERROR]", e)


# ================================================================ missions: delivery flights and planned missions
MISSION_MSGS = {"MISSION_REQUEST_INT", "MISSION_REQUEST", "MISSION_ACK", "MISSION_COUNT", "MISSION_ITEM_INT",
                "MISSION_CURRENT", "MISSION_ITEM_REACHED"}
FRAME_REL, FRAME_MISSION = mav.MAV_FRAME_GLOBAL_RELATIVE_ALT_INT, mav.MAV_FRAME_MISSION
WP, LOITER, LOITER_T, RTL_CMD, LAND, TAKEOFF, SPEED = (mav.MAV_CMD_NAV_WAYPOINT, mav.MAV_CMD_NAV_LOITER_UNLIM, mav.MAV_CMD_NAV_LOITER_TIME,
                                                       mav.MAV_CMD_NAV_RETURN_TO_LAUNCH, mav.MAV_CMD_NAV_LAND, mav.MAV_CMD_NAV_TAKEOFF,
                                                       mav.MAV_CMD_DO_CHANGE_SPEED)
NAV = (WP, LOITER, LOITER_T, LAND, TAKEOFF)          # items with a position
YAW_P4 = (WP, LOITER, LAND, TAKEOFF)                 # items whose param 4 is a heading (NaN = don't care)
LEGS = {"deliver": "to the customer", "return": "back to the restaurant", "plan": "of the planned mission"}


def what(leg, name):
    """'the flight to the restaurant', or 'the mission “Survey”'."""
    return f"the mission “{name}”" if leg == "plan" else f"the flight {LEGS[leg]}"


def flying(leg, name):
    return f"Flying “{name}”." if leg == "plan" else f"Flying {LEGS[leg]}."
PLAN_CMDS = {"takeoff": TAKEOFF, "waypoint": WP, "loiter_time": LOITER_T, "loiter": LOITER, "land": LAND, "rtl": RTL_CMD, "speed": SPEED}
PLAN_NAMES = {v: k for k, v in PLAN_CMDS.items()}


def item(cmd, lat=None, lon=None, alt=0.0, p1=0.0, p2=0.0, frame=None):
    positioned = lat is not None
    return {"cmd": cmd, "frame": frame if frame is not None else (FRAME_REL if positioned or cmd in (TAKEOFF, LAND) else FRAME_MISSION),
            "p1": float(p1), "p2": float(p2), "x": int(round(lat * 1e7)) if positioned else 0,
            "y": int(round(lon * 1e7)) if positioned else 0, "z": float(alt)}


def speed_item(mps):
    i = item(SPEED, p1=1, p2=mps)
    i["p3"] = -1.0
    return i


DROP_SPOTS = ("rooftop", "ground")                   # Payra does not deliver to balconies
MAX_STOREYS = 40


def hover_height(order):
    """Metres above the take-off point at which the drone holds over the drop spot: the height of the
    customer's roof (storeys x --floor-height), plus the hover height above the marker."""
    drop = order.get("drop", {})
    storeys = 0.0
    if drop.get("spot") in ("rooftop", "balcony"):       # balcony: orders saved before it was dropped
        try:
            storeys = max(0.0, float(str(drop.get("storeys", drop.get("floor", ""))).strip() or 0))
        except ValueError:
            storeys = 0.0
    return ARGS.hover_alt + storeys * ARGS.floor_height


def from_restaurant(order):
    """Metres between the drone and the order's restaurant, or None if either position is unknown."""
    rest = order.get("rest", {})
    if S["lat"] is None or rest.get("lat") is None:
        return None
    return ground_dist(S["lat"], S["lon"], rest["lat"], rest["lng"])


def not_at_restaurant(order):
    """Why a delivery can't start from where the drone stands, or None. The food is loaded at the
    restaurant, so the flight to the customer starts on that restaurant's pad."""
    d = from_restaurant(order)
    if d is not None and d > ARGS.pad_radius:
        name = order.get("rest", {}).get("name", "the restaurant")
        return f"The drone is {d:.0f} m from {name}. A delivery starts on the restaurant's pad: bring the drone there first."
    return None


def landing_pad(order):
    """Where the return flight lands: the spot the delivery took off from, or else the restaurant's pin."""
    pad = order.get("pad") or {}
    if pad.get("lat") is not None:
        return pad["lat"], pad["lon"]
    rest = order.get("rest", {})
    return rest["lat"], rest["lng"]


def build_leg(order, leg):
    """The mission items of one delivery flight, or (None, why not)."""
    drop = order.get("drop", {})
    hover = hover_height(order)
    cruise = max(ARGS.cruise_alt, hover + 5)
    if cruise > MAX_ALT:
        return None, f"This drop spot needs {cruise:.0f} m, above the {MAX_ALT:.0f} m ceiling."
    speed = speed_item(ARGS.speed)
    if leg == "deliver":      # from the ground at the restaurant: fly to the drop spot, come down to hover, stay
        items = [item(TAKEOFF, S["lat"], S["lon"], cruise), speed,
                 item(WP, drop["lat"], drop["lng"], cruise), item(WP, drop["lat"], drop["lng"], hover),
                 item(LOITER, drop["lat"], drop["lng"], hover)]
    elif leg == "return":       # from the hover: climb, fly back to the restaurant's pad, land
        lat, lon = landing_pad(order)
        items = [speed, item(WP, S["lat"], S["lon"], cruise),
                 item(WP, lat, lon, cruise), item(LAND, lat, lon, 0)]
    else:
        return None, "Unknown flight."
    return items, None


def plan_items(raw):
    """A mission from the pilot site's planner -> (items, path length m, None) or (None, None, [problems])."""
    if not isinstance(raw, list) or not raw:
        return None, None, ["The mission is empty."]
    if len(raw) > 300:
        return None, None, ["A mission may have at most 300 items."]
    errs, out, path, prev = [], [], 0.0, None
    for n, it in enumerate(raw, 1):
        it = it if isinstance(it, dict) else {}
        kind = it.get("cmd")
        if kind not in PLAN_CMDS:
            errs.append(f"Item {n}: unknown command.")
            continue
        if kind == "speed":
            v = num(it.get("speed"))
            if v is None or not 1 <= v <= 15:
                errs.append(f"Item {n}: speed must be between 1 and 15 m/s.")
            else:
                out.append(speed_item(v))
            continue
        if kind == "rtl":
            out.append(item(RTL_CMD))
            continue
        lat, lon, alt, hold = num(it.get("lat")), num(it.get("lon")), num(it.get("alt")), num(it.get("hold")) or 0.0
        positioned = lat is not None or lon is not None
        if positioned and not valid_point(lat, lon):
            errs.append(f"Item {n}: invalid position.")
            continue
        if kind in ("waypoint", "loiter_time", "loiter") and not positioned:
            errs.append(f"Item {n}: needs a position.")
            continue
        if kind != "land" and (alt is None or not 2 <= alt <= MAX_ALT):
            errs.append(f"Item {n}: height must be between 2 and {MAX_ALT:.0f} m above home.")
            continue
        if not 0 <= hold <= 600:
            errs.append(f"Item {n}: wait must be between 0 and 600 s.")
            continue
        if positioned:
            if S["lat"] is not None and ground_dist(S["lat"], S["lon"], lat, lon) > 5000:
                errs.append(f"Item {n} is more than 5 km from the drone.")
                continue
            if prev:
                path += ground_dist(prev[0], prev[1], lat, lon)
            prev = (lat, lon)
        if kind == "takeoff":
            out.append(item(TAKEOFF, lat if positioned else S["lat"], lon if positioned else S["lon"], alt))
        elif kind == "waypoint":
            out.append(item(WP, lat, lon, alt, p1=hold))
        elif kind == "loiter_time":
            out.append(item(LOITER_T, lat, lon, alt, p1=max(1.0, hold)))
        elif kind == "loiter":
            out.append(item(LOITER, lat, lon, alt))
        elif kind == "land":
            out.append(item(LAND, lat, lon, 0) if positioned else item(LAND, alt=0))
    if not errs and not any(i["cmd"] in NAV or i["cmd"] == RTL_CMD for i in out):
        errs.append("The mission has nowhere to fly.")
    if not errs and path > 8000:
        errs.append(f"The mission is {path / 1000:.1f} km long; the drone flies about 2 km on one battery.")
    return (None, None, errs) if errs else (out, path, None)


def plan_from(raw, home_amsl):
    """An item read from the drone -> the planner's form."""
    cmd, x, y, z = raw["cmd"], raw["x"] / 1e7, raw["y"] / 1e7, raw["z"]
    if raw.get("frame") in (mav.MAV_FRAME_GLOBAL, mav.MAV_FRAME_GLOBAL_INT) and home_amsl is not None:
        z -= home_amsl
    kind = PLAN_NAMES.get(cmd)
    if kind is None:
        return {"cmd": "other", "id": cmd}
    if kind == "speed":
        return {"cmd": "speed", "speed": round(raw["p2"], 1)}
    if kind == "rtl":
        return {"cmd": "rtl"}
    out = {"cmd": kind, "alt": round(z, 1)}
    if raw["x"] or raw["y"]:
        out.update(lat=round(x, 7), lon=round(y, 7))
    if kind in ("waypoint", "loiter_time"):
        out["hold"] = round(raw["p1"])
    return out


def same_item(a, b):
    if a["cmd"] != b["cmd"]:
        return False
    if a["cmd"] in NAV and a["cmd"] != TAKEOFF and (abs(a["x"] - b["x"]) > 2 or abs(a["y"] - b["y"]) > 2):
        return False
    if a["cmd"] in NAV and a["cmd"] != LAND and abs(a["z"] - b["z"]) > 0.1:
        return False
    return a["cmd"] != SPEED or abs(a["p2"] - b["p2"]) < 0.05


class Flights:
    """Upload a flight to the drone, read it back, start it, and follow it. One at a time, whether it
    is a delivery flight from the operator console or a mission from the pilot site's planner."""

    def __init__(self):
        self.state, self.message = "idle", "No flight loaded."
        self.leg = self.order = self.items = self.name = None
        self.t = None                               # the transfer in progress
        self.start = None                           # the start sequence in progress
        self.current, self.reached, self.cache = None, -1, None
        self.started_at = None
        self.want = None                            # a pause or resume waiting for the drone to confirm it

    # ---- what the pages see
    def status(self):
        n = len(self.items) if self.items else 0
        path = [[i["x"] / 1e7, i["y"] / 1e7, round(i["z"], 1)] for i in (self.items or []) if i["cmd"] in NAV and (i["x"] or i["y"])]
        first = 0 if is_px4() else 1
        return {"type": "flight", "state": self.state, "message": self.message, "leg": self.leg, "order": self.order,
                "name": self.name, "total": n - (0 if is_px4() or not n else 1), "current": None if self.current is None else max(0, self.current - first + 1),
                "blockers": self.blockers() if self.state == "ready" else [], "path": path[1:] if not is_px4() and path else path,
                "hover_alt": hover_height(ORDERS.get(self.order) or {}) if self.order else None}

    def publish(self):
        txt = json.dumps(self.status(), allow_nan=False)
        if txt != self.cache:
            self.cache = txt
            emit(json.loads(txt))

    def set(self, state, message):
        self.state, self.message = state, message
        print(f"[FLIGHT] {state}: {message}")
        self.publish()

    def on_link(self, now):
        if self.t or self.state in ("uploading", "verifying", "starting"):
            self.t = self.start = None
            self.set("error", "Contact with the drone was lost during the transfer. Upload the flight again.")

    # ---- commands
    def command(self, key, c, now, sid=None):
        if key == "flight_upload":
            return self.upload(str(c.get("order")), str(c.get("leg")), now)
        if key == "plan_upload":
            return self.upload_plan(c.get("items"), str(c.get("name") or "Mission")[:60], now)
        if key == "plan_download":
            return self.download(now, sid)
        if key == "mission_clear":
            return self.clear(now)
        if key == "flight_start":
            return self.begin_start(now)
        if key == "flight_pause" and self.state == "running":
            set_mode("hold")
            self.want = ("hold", "paused", "Paused. The drone is holding where it is.", now + 4)
            return
        if key == "flight_resume" and self.state == "paused":
            set_mode("mission")
            self.want = ("mission", "running", flying(self.leg, self.name), now + 4)
            return
        if key == "flight_clear" and self.state in ("ready", "error", "complete", "idle"):
            self.leg = self.order = self.items = self.name = None
            return self.set("idle", "No flight loaded.")
        note(f"'{key}' is not possible right now", "warn", True)

    def busy(self):
        return self.t is not None or self.state in ("uploading", "verifying", "starting", "running", "paused")

    def upload(self, order_id, leg, now):
        if self.busy():
            return note("A flight is already in progress", "warn", True)
        order = ORDERS.get(order_id)
        if not order or leg not in LEGS or leg == "plan":
            return note("That order or flight doesn't exist", "warn", True)
        if leg == "deliver" and order["stage"] in ("cancelled", "missed", "done"):
            return note(f"Order {order_id} is {'not received' if order['stage'] == 'missed' else order['stage']}: no flight to send", "warn", True)
        if leg == "deliver" and S["flying"]:
            return note("That flight starts from the ground, and the drone is in the air", "warn", True)
        if leg == "return" and not S["flying"]:
            return note("The return flight starts from the hover, and the drone is on the ground", "warn", True)
        if S["lat"] is None or (S["gps_fix"] or 0) < 3:
            return note("The drone has no position fix yet", "warn", True)
        if leg == "deliver" and not_at_restaurant(order):
            return self.set("error", not_at_restaurant(order))
        items, why = build_leg(order, leg)
        if not items:
            return self.set("error", why)
        if leg == "deliver":                         # the return flight lands where this one takes off
            with LOCK:
                order["pad"] = {"lat": S["lat"], "lon": S["lon"]}
        self.send(items, leg, order_id, None, now)

    def upload_plan(self, raw, name, now):
        if self.busy():
            return note("A flight is already in progress; pause or finish it first", "warn", True)
        if S["lat"] is None or (S["gps_fix"] or 0) < 3:
            return note("The drone has no position fix yet", "warn", True)
        items, path, errs = plan_items(raw)
        if errs:
            emit({"type": "plan_rejected", "errors": errs[:8]}, operators_only=True)
            return self.set("error", "The mission was not sent: " + errs[0])
        self.send(items, "plan", None, name, now)

    def send(self, items, leg, order_id, name, now):
        if S["flying"] and mode_is("mission"):
            set_mode("hold")                         # never swap the flight plan under a drone that is flying one
        if not is_px4():                             # ArduPilot keeps "home" in slot 0; real items start at 1
            items = [item(WP, S["lat"], S["lon"], 0)] + items
        self.leg, self.order, self.items, self.name = leg, order_id, items, name
        self.current, self.reached = None, -1
        self.t = {"kind": "upload", "sent": set(), "at": now, "tries": 0}
        conn.mav.mission_count_send(V["sys"], V["comp"], len(items), 0)
        self.set("uploading", f"Sending {what(leg, name)} to the drone…")

    def download(self, now, sid):
        if self.t:
            return note("Wait for the current transfer to finish", "warn", True)
        self.t = {"kind": "download", "got": {}, "count": None, "at": now, "tries": 0, "to": sid}
        conn.mav.mission_request_list_send(V["sys"], V["comp"], 0)

    def clear(self, now):
        if self.busy():
            return note("A flight is in progress", "warn", True)
        conn.mav.mission_clear_all_send(V["sys"], V["comp"], 0)
        self.leg = self.order = self.items = self.name = None
        self.set("idle", "The drone's mission was cleared.")

    def send_item(self, seq):
        i = self.items[seq]
        conn.mav.mission_item_int_send(V["sys"], V["comp"], seq, i["frame"], i["cmd"], 0, 1,
                                       i["p1"], i["p2"], i.get("p3", 0.0), NAN if i["cmd"] in YAW_P4 else 0.0,
                                       i["x"], i["y"], i["z"], 0)

    # ---- messages from the drone
    def handle(self, m, now):
        t, kind = m.get_type(), self.t and self.t["kind"]
        if t in ("MISSION_REQUEST_INT", "MISSION_REQUEST") and kind == "upload":
            if 0 <= m.seq < len(self.items):
                self.send_item(m.seq)
                self.t["sent"].add(m.seq)
                self.t["at"] = now
        elif t == "MISSION_ACK" and kind == "upload":
            if m.type != mav.MAV_MISSION_ACCEPTED:
                self.t = None
                return self.set("error", f"The drone refused the flight (code {m.type}).")
            self.t = {"kind": "verify", "got": {}, "count": None, "at": now, "tries": 0}
            conn.mav.mission_request_list_send(V["sys"], V["comp"], 0)
            self.set("verifying", "Reading the flight back from the drone to check it…")
        elif t == "MISSION_COUNT" and kind in ("verify", "download"):
            self.t.update(count=m.count, at=now)
            if kind == "verify" and m.count != len(self.items):
                self.t = None
                return self.set("error", f"The drone holds {m.count} items, not the {len(self.items)} sent. Upload again.")
            if m.count == 0:
                return self.download_done()
            conn.mav.mission_request_int_send(V["sys"], V["comp"], 0, 0)
        elif t == "MISSION_ITEM_INT" and kind in ("verify", "download"):
            if self.t["count"] is None or m.seq in self.t["got"]:
                return
            self.t["got"][m.seq] = {"cmd": m.command, "frame": m.frame, "x": m.x, "y": m.y, "z": m.z, "p1": m.param1, "p2": m.param2}
            self.t["at"] = now
            if len(self.t["got"]) < self.t["count"]:
                return conn.mav.mission_request_int_send(V["sys"], V["comp"], max(self.t["got"]) + 1, 0)
            conn.mav.mission_ack_send(V["sys"], V["comp"], mav.MAV_MISSION_ACCEPTED, 0)
            if kind == "download":
                return self.download_done()
            first = 0 if is_px4() else 1
            ok = all(same_item(self.items[i], self.t["got"][i]) for i in range(first, len(self.items)))
            self.t = None
            if not ok:
                return self.set("error", "The flight on the drone doesn't match what was sent. Upload again.")
            self.set("ready", f"Flight {LEGS[self.leg]} is on the drone and checked." if self.leg != "plan"
                     else f"“{self.name}” is on the drone and checked: {len(self.items) - (0 if is_px4() else 1)} items.")
            if self.leg == "deliver":
                ORDERS.open_window(self.order, now)
        elif t == "MISSION_CURRENT" and self.state in ("running", "paused"):
            self.current = m.seq
        elif t == "MISSION_ITEM_REACHED" and self.state in ("running", "paused"):
            self.reached = max(self.reached, m.seq)

    def download_done(self):
        got, n, to = self.t["got"], self.t["count"] or 0, self.t.get("to")
        self.t = None
        first = 0 if is_px4() else 1
        home_amsl = (S["alt_amsl"] - S["alt_m"]) if S["alt_amsl"] is not None and S["alt_m"] is not None else None
        home = {"lat": got[0]["x"] / 1e7, "lon": got[0]["y"] / 1e7} if not is_px4() and 0 in got and (got[0]["x"] or got[0]["y"]) else None
        items = [plan_from(got[i], home_amsl) for i in range(first, n) if i in got]
        emit({"type": "plan", "source": "drone", "items": items, "home": home, "for": to}, operators_only=True)
        note(f"Read the mission on the drone: {len(items)} item{'s' if len(items) != 1 else ''}.", "info", True)

    # ---- starting
    def ground_start(self):
        first = next((i for i in (self.items or [])[(0 if is_px4() else 1):] if i["cmd"] in NAV or i["cmd"] == RTL_CMD), None)
        return first is not None and first["cmd"] == TAKEOFF

    def blockers(self):
        b = []
        if V["hb"] is None or time.time() - V["hb"] > STALE:
            return ["No contact with the drone."]
        if (S["gps_fix"] or 0) < 3:
            b.append("Waiting for a GPS fix.")
        if self.leg == "deliver" and S["flying"]:
            b.append("The drone is already in the air.")
        if self.leg == "deliver" and not S["flying"]:
            order = ORDERS.get(self.order)
            if order and not_at_restaurant(order):
                b.append(not_at_restaurant(order))
        if self.leg == "return" and not S["flying"]:
            b.append("The drone is on the ground.")
        if self.leg == "plan" and self.ground_start() and S["flying"]:
            b.append("This mission starts with a take-off, and the drone is in the air.")
        if self.leg == "plan" and not self.ground_start() and not S["flying"]:
            b.append("This mission has no take-off. Add one, or take off first.")
        if self.leg != "return" and S["battery_pct"] is not None and 0 <= S["battery_pct"] < 30:   # going home is never refused
            b.append(f"Battery is at {S['battery_pct']}%, under the 30% return threshold.")
        return b

    def begin_start(self, now):
        if self.state != "ready":
            return note("Upload a flight first", "warn", True)
        b = self.blockers()
        if b:
            return self.set("ready", "Can't start: " + b[0])
        first = 0 if is_px4() else 1
        conn.mav.mission_set_current_send(V["sys"], V["comp"], first)
        PILOT["takeoff"] = PILOT["goto"] = None
        self.start = {"step": "mode" if not is_px4() and not S["flying"] else "go", "at": now, "deadline": now + 12}
        if self.start["step"] == "mode":
            set_mode("guided")
        self.set("starting", "Starting…")

    def start_tick(self, now):
        """ArduCopter needs GUIDED, then armed, then MISSION_START. PX4 does all three on MISSION_START."""
        s = self.start
        if now > s["deadline"]:
            self.start = None
            return self.set("ready", "The drone didn't start. Check its messages, then try again.")
        if s["step"] == "mode" and (mode_is("guided") or now - s["at"] > 2):
            send_cmd(mav.MAV_CMD_COMPONENT_ARM_DISARM, 1)
            s.update(step="arm", at=now)
        elif s["step"] == "arm" and S["armed"]:
            s.update(step="go", at=now - 1)
        elif s["step"] == "go" and now - s["at"] >= 1:
            send_cmd(mav.MAV_CMD_MISSION_START, 0, len(self.items) - 1)
            s.update(step="wait", at=now)
        elif s["step"] == "wait" and (mode_is("mission") and S["armed"]):
            self.start = None
            self.started_at = now
            self.set("running", flying(self.leg, self.name))
            ORDERS.on_flight(self.order, self.leg, "started")
        elif s["step"] == "wait" and now - s["at"] > 3:
            s.update(step="go", at=now - 1)          # ask again

    def on_ack(self, m, now):
        if self.start and m.command in (mav.MAV_CMD_MISSION_START, mav.MAV_CMD_COMPONENT_ARM_DISARM) and m.result not in (0, 5):
            self.start = None
            self.set("ready", "The drone refused to start. Its last message says why.")

    # ---- housekeeping, several times a second
    def ended_where(self, i):
        """Did the drone come down where this item says?"""
        if i["cmd"] == RTL_CMD:
            return S["home_lat"] is None or ground_dist(S["lat"], S["lon"], S["home_lat"], S["home_lon"]) < 6
        if not (i["x"] or i["y"]):
            return True
        return ground_dist(S["lat"], S["lon"], i["x"] / 1e7, i["y"] / 1e7) < 6

    def tick(self, now):
        if self.t and now - self.t["at"] > 1.2:
            self.t["tries"] += 1
            self.t["at"] = now
            if self.t["tries"] > 5:
                kind, self.t = self.t["kind"], None
                if kind == "download":
                    return note("The drone stopped answering while its mission was being read.", "warn", True)
                return self.set("error", "The drone stopped answering during the transfer. Upload again.")
            if self.t["kind"] == "upload":
                conn.mav.mission_count_send(V["sys"], V["comp"], len(self.items), 0)
            elif self.t["count"] is None:
                conn.mav.mission_request_list_send(V["sys"], V["comp"], 0)
            else:
                conn.mav.mission_request_int_send(V["sys"], V["comp"], len(self.t["got"]), 0)
        if self.start:
            self.start_tick(now)
        if self.want:                               # say "paused" only once the drone itself reports the mode
            mode, state, message, deadline = self.want
            if mode_is(mode):
                self.want = None
                self.set(state, message)
            elif now > deadline:
                self.want = None
                note("The drone didn't change mode. Try again, or use the RC transmitter.", "warn", True)
        if self.state in ("running", "paused") and now - (self.started_at or now) > 4 and S["lat"] is not None:
            last = len(self.items) - 1
            end = self.items[last]
            landed_end = end["cmd"] in (LAND, RTL_CMD) and not S["armed"] and self.ended_where(end)
            hover_end = end["cmd"] == LOITER and (self.current == last or self.reached >= last - 1) \
                and ground_dist(S["lat"], S["lon"], end["x"] / 1e7, end["y"] / 1e7) < 4 and abs((S["alt_m"] or 0) - end["z"]) < 2
            wp_end = self.leg == "plan" and end["cmd"] in (WP, LOITER_T) and self.reached >= last
            if landed_end or hover_end or wp_end:
                self.set("complete", "Arrived: " + ("landed." if landed_end else f"holding at {end['z']:.0f} m above the drop spot."
                                                     if self.leg == "deliver" else "holding at the last waypoint." if wp_end
                                                     else f"holding at {end['z']:.0f} m."))
                ORDERS.on_flight(self.order, self.leg, "arrived")
            elif not S["armed"]:
                self.set("error", "The flight ended away from its destination: the drone landed somewhere else.")
            elif self.state == "running" and not self.want and not self.start and not mode_is("mission"):
                self.set("paused", f"Interrupted: the drone is in {S['mode']}. Resume continues the flight from its current waypoint.")
        self.publish()


MISSION = Flights()


# ================================================================ orders
# waiting: the food is loaded and the delivery flight checked; the drone stays on the pad until the customer
# says "I'm at my marker". missed: they didn't within HANDOFF_WINDOW_S, so the drone never left.
STAGES = ["placed", "accepted", "waiting", "to_customer", "at_customer", "lowering", "released", "returning", "done",
          "cancelled", "missed"]
IN_FLIGHT = ("to_customer", "at_customer", "lowering", "released", "returning")
CLOSED = ("done", "cancelled", "missed")
OLD_STAGES = {"to_restaurant": "accepted", "at_restaurant": "accepted"}   # from when drones flew out of a depot


class Orders:
    def __init__(self):
        self.path = DATA / "orders.json"
        try:
            self.list = json.loads(self.path.read_text(encoding="utf-8"))
        except Exception:
            self.list = []
        for o in self.list:
            o["stage"] = OLD_STAGES.get(o.get("stage"), o.get("stage"))

    def save(self):
        self.path.write_text(json.dumps(self.list, indent=1), encoding="utf-8")
        emit({"type": "orders", "orders": self.list}, operators_only=True)

    def get(self, order_id):
        with LOCK:
            return next((o for o in self.list if o["id"] == order_id), None)

    def add(self, raw):
        """An order from the customer site. Returns (order, None) or (None, why)."""
        try:
            order = {
                "id": str(raw["id"])[:24], "customer": str(raw.get("customer", ""))[:60], "phone": str(raw.get("phone", ""))[:24],
                "markerId": int(raw["markerId"]), "total": float(raw.get("total", 0)), "grams": float(raw.get("grams", 0)),
                "rest": {"id": str(raw["rest"].get("id", ""))[:40], "name": str(raw["rest"]["name"])[:60],
                         "lat": float(raw["rest"]["lat"]), "lng": float(raw["rest"]["lng"])},
                "drop": {"lat": float(raw["drop"]["lat"]), "lng": float(raw["drop"]["lng"]), "line": str(raw["drop"].get("line", ""))[:140],
                         "spot": str(raw["drop"].get("spot", ""))[:20], "storeys": int(raw["drop"].get("storeys") or 0),
                         "note": str(raw["drop"].get("note", ""))[:160], "source": str(raw["drop"].get("source", ""))[:10],
                         "accuracy": raw["drop"].get("accuracy") if isinstance(raw["drop"].get("accuracy"), (int, float)) else None},
                "items": [{"name": str(i["name"])[:60], "qty": int(i["qty"])} for i in raw.get("items", [])][:20],
            }
        except (KeyError, TypeError, ValueError):
            return None, "The order is missing something."
        if not re.fullmatch(r"[A-Za-z0-9-]{3,24}", order["id"]):
            return None, "The order number isn't valid."
        for pt in (order["rest"], order["drop"]):
            if not (abs(pt["lat"]) <= 90 and abs(pt["lng"]) <= 180) or (pt["lat"] == 0 and pt["lng"] == 0):
                return None, "The order has an invalid position."
        drop = order["drop"]
        if drop["spot"] not in DROP_SPOTS:
            return None, "Payra lowers food onto a rooftop or at ground level only."
        if drop["spot"] == "ground":
            drop["storeys"] = 0
        elif not 1 <= drop["storeys"] <= MAX_STOREYS:
            return None, "A rooftop order needs how many storeys the building has."
        if max(ARGS.cruise_alt, hover_height(order) + 5) > MAX_ALT:
            return None, (f"A {drop['storeys']}-storey roof is too high: the drone would fly above its "
                          f"{MAX_ALT:.0f} m ceiling.")
        with LOCK:
            if self.get(order["id"]):
                return None, "That order number is already taken."
            order.update(stage="placed", placedAt=time.time(), updatedAt=time.time(), history=[["placed", time.time(), "customer"]])
            self.list.insert(0, order)
            self.save()
        note(f"New order {order['id']} from {order['rest']['name']}", "ok", True)
        return order, None

    def set_stage(self, order_id, stage, by):
        with LOCK:
            o = self.get(order_id)
            if not o or stage not in STAGES or o["stage"] == stage:
                return False
            if by == "customer" and not (stage == "cancelled" and o["stage"] in ("placed", "accepted")):
                return False
            o.update(stage=stage, updatedAt=time.time())
            o["history"].append([stage, time.time(), by])
            self.save()
        return True

    def on_flight(self, order_id, leg, event):
        """A flight started or arrived: move the order on without the operator having to."""
        stage = {("deliver", "started"): "to_customer", ("deliver", "arrived"): "at_customer",
                 ("return", "started"): "returning", ("return", "arrived"): "done"}.get((leg, event))
        if stage and order_id:
            self.set_stage(order_id, stage, by="drone")

    def active(self):
        with LOCK:
            return next((o for o in self.list if o["stage"] in IN_FLIGHT), None)

    # ---- the hand-off window
    def open_window(self, order_id, now):
        """The delivery flight is on the drone and checked, so the food is loaded: start the customer's countdown.
        A second upload for the same order keeps the countdown it already has."""
        with LOCK:
            o = self.get(order_id)
            if not o or o["stage"] != "accepted":
                return
            o["window"] = {"opens": now, "ends": now + HANDOFF_WINDOW_S}
        self.set_stage(order_id, "waiting", by="drone")
        note(f"Order {order_id}: the customer has {HANDOFF_WINDOW_S // 60} minutes to reach the marker. "
             "The flight starts when they do.", "info", True)

    def here(self, order_id):
        """The customer says they are at their marker. Returns (ok, why)."""
        now = time.time()
        with LOCK:
            o = self.get(order_id)
            if not o or o["stage"] != "waiting":
                return False, "Your drone isn't waiting for you."
            if o.get("hereAt"):
                return True, None
            if now > o["window"]["ends"] + 2:                 # a little grace for the trip over the network
                return False, "The 5 minutes are over."
            o["hereAt"] = now
            o["updatedAt"] = now
            self.save()
        note(f"Order {order_id}: the customer is at the marker.", "ok", True)      # the dispatcher starts the flight
        return True, None

    def expire(self, now):
        """Nobody came to the marker in time: the order is not received and the drone stays on the pad."""
        with LOCK:
            late = [o["id"] for o in self.list if o["stage"] == "waiting" and not o.get("hereAt")
                    and now > o.get("window", {}).get("ends", now) + 2]
        for oid in late:
            if self.set_stage(oid, "missed", by="timeout"):
                note(f"Order {oid} not received: the customer didn't reach the marker within "
                     f"{HANDOFF_WINDOW_S // 60} minutes. The food is still on the drone: the restaurant takes it off. "
                     "Refund the food only; the delivery fee is kept.", "warn", True)

    def for_customer(self, order_id):
        o = self.get(order_id)
        if not o:
            return None
        mine = o["stage"] in IN_FLIGHT
        out = {"id": o["id"], "stage": o["stage"], "updatedAt": o["updatedAt"], "drone": public_drone() if mine else None,
               "hover_alt": hover_height(o), "here": bool(o.get("hereAt")),
               "raising": o["stage"] == "released" and bool(o.get("raising"))}
        if o["stage"] == "waiting" and o.get("window"):
            out["window_left"] = round(max(0.0, o["window"]["ends"] - time.time()), 1)
            out["window_s"] = HANDOFF_WINDOW_S
        return out


ORDERS = Orders()


# ================================================================ anti-theft alerts
class Alerts:
    """Each alert is a folder: alert.json and the photographs the drone sent with it."""

    def __init__(self):
        self.root = DATA / "alerts"
        self.list = []
        for f in sorted(self.root.glob("*/alert.json")):
            try:
                self.list.append(json.loads(f.read_text(encoding="utf-8")))
            except Exception:
                pass
        self.list.sort(key=lambda a: -a["at"])

    def add(self, info, photos=()):
        now = time.time()
        kind = str(info.get("kind") or "tether_pull")[:30]
        ref = str(info.get("ref") or "")[:40]          # the drone's own id for this theft (retries carry it)
        with LOCK:
            if ref:
                again = next((a for a in self.list if a.get("ref") == ref), None)
                if again:
                    return again                       # a retry of a report that already arrived
            # One theft is reported twice: a short MAVLink text over the radio at once, then the
            # photographs over the network a moment later. They are one alert.
            recent = next((a for a in self.list if a["kind"] == kind and now - a["at"] < 90), None)
            if recent and not photos:
                return None
            if recent and not recent["photos"]:
                folder = self.root / recent["id"]
                for n, (ext, data) in enumerate(photos, 1):
                    (folder / f"photo-{n}.{ext}").write_bytes(data)
                    recent["photos"].append(f"photo-{n}.{ext}")
                for k in ("lat", "lon", "tension_kg"):
                    if isinstance(info.get(k), (int, float)):
                        recent[k] = info[k]
                recent["photo_info"] = photo_info(info)
                recent["ref"] = ref
                recent["note"] = (recent["note"] + " " + str(info.get("note") or "")).strip()[:300]
                (folder / "alert.json").write_text(json.dumps(recent, indent=1), encoding="utf-8")
                print(f"[ALERT] {len(recent['photos'])} photo(s) added to {recent['id']}")
                emit({"type": "alert", "alert": recent}, operators_only=True)
                return recent
            alert_id = time.strftime("%Y%m%d-%H%M%S", time.localtime(now)) + "-" + secrets.token_hex(2)
            folder = self.root / alert_id
            folder.mkdir(parents=True, exist_ok=True)
            names = []
            for n, (ext, data) in enumerate(photos, 1):
                name = f"photo-{n}.{ext}"
                (folder / name).write_bytes(data)
                names.append(name)
            order = ORDERS.active()
            alert = {"id": alert_id, "at": now, "kind": kind,
                     "note": str(info.get("note") or "")[:300], "source": str(info.get("source") or "the drone")[:60],
                     "lat": info.get("lat") if isinstance(info.get("lat"), (int, float)) else S["lat"],
                     "lon": info.get("lon") if isinstance(info.get("lon"), (int, float)) else S["lon"],
                     "tension_kg": info.get("tension_kg") if isinstance(info.get("tension_kg"), (int, float)) else S["tension_kg"],
                     "order": str(info.get("order") or (order["id"] if order else "") or "")[:24],
                     "photos": names, "photo_info": photo_info(info), "ref": ref, "acknowledged": None}
            (folder / "alert.json").write_text(json.dumps(alert, indent=1), encoding="utf-8")
            self.list.insert(0, alert)
        print(f"[ALERT] {alert['kind']} with {len(names)} photo(s): {alert['note']}")
        emit({"type": "alert", "alert": alert}, operators_only=True)
        return alert

    def add_evidence(self, alert_id, info, photos):
        """The drone's face/head crops for an alert, sent after it has looked through the photographs.
        Replaces any earlier evidence for the same alert (so a retry does no harm)."""
        with LOCK:
            a = next((x for x in self.list if x["id"] == alert_id), None)
            if not a:
                return None
            folder = self.root / a["id"]
            for old in a.get("evidence") or []:
                (folder / old).unlink(missing_ok=True)
            a["evidence"] = []
            for n, (ext, data) in enumerate(photos, 1):
                (folder / f"evidence-{n}.{ext}").write_bytes(data)
                a["evidence"].append(f"evidence-{n}.{ext}")
            people = info.get("people")
            a["people"] = int(people) if isinstance(people, (int, float)) and 0 <= people < 1000 else None
            a["evidence_note"] = str(info.get("note") or "")[:300]
            (folder / "alert.json").write_text(json.dumps(a, indent=1), encoding="utf-8")
        print(f"[ALERT] {len(a['evidence'])} evidence crop(s), {a['people']} people, added to {a['id']}")
        emit({"type": "alert", "alert": a}, operators_only=True)
        return a

    def acknowledge(self, alert_id):
        with LOCK:
            a = next((x for x in self.list if x["id"] == alert_id), None)
            if not a or a["acknowledged"]:
                return
            a["acknowledged"] = time.time()
            (self.root / a["id"] / "alert.json").write_text(json.dumps(a, indent=1), encoding="utf-8")
        emit({"type": "alerts", "alerts": self.list}, operators_only=True)

    def photo(self, alert_id, name):
        if not re.fullmatch(r"[0-9]{8}-[0-9]{6}-[0-9a-f]{4}", alert_id) or not re.fullmatch(r"(photo|evidence)-[0-9]{1,2}\.(jpg|png)", name):
            return None
        path = self.root / alert_id / name
        return path if path.is_file() else None


def photo_info(info):
    """Per-photograph time and position sent by the drone (for the console's captions), cleaned."""
    out = []
    for p in (info.get("photo_info") or [])[:12]:
        if not isinstance(p, dict):
            continue
        row = {k: p[k] for k in ("t", "lat", "lon", "alt_m") if isinstance(p.get(k), (int, float))}
        row["before"] = bool(p.get("before"))
        out.append(row)
    return out


ALERTS = Alerts()


# ================================================================ deliveries, without anybody at the controls
SETTLE_S = 3.0                  # hold still above the marker this long before the box goes down
RELEASE_S = 8.0                 # box on the marker: time for the bag to come free
STALL_S = 8.0                   # the rope hasn't moved for this long: something is stuck
WINCH_LIMIT_S = 300.0           # no lowering or raising takes longer than this
SLACK_KG = 0.5                  # less than the box weighs: it is standing on something
PRESS_GOOD_S = 180.0            # a customer who pressed longer ago than this may have left the marker
ORDER_GOOD_S = 3600.0           # an older order that never left is not sent by itself
EVIDENCE_S = 20.0               # rope cut: stay this long for the photographs, then go home


class Dispatcher:
    """Takes each order from placed to done: accept it, give the kitchen its loading time, put the flight on the
    drone, start it when the customer is at the marker, lower the box, raise it, fly home.

    It runs in the MAVLink thread, several times a second, and works from the order's stage and what the drone
    reports, so a restarted bridge carries on where it was. When something isn't as expected it stops the winch,
    leaves the drone holding, and says so: 'paused' waits for an operator to take control and continue."""

    def __init__(self):
        self.order = None           # the id it is working on
        self.text = "Waiting for orders."
        self.paused = None          # why it stopped, or None
        self.problem = None         # what it is waiting on, already told to the operators
        self.manual = None          # an operator's "send the drone now"
        self.told = {}              # warning -> when the operators last heard it
        self.reset()

    def reset(self):
        self.step = None            # {"key", "at", "best", "moved"}: the part of the drop in progress
        self.upload_at = self.start_at = self.grace = 0.0
        self.starts = 0

    def view(self):
        return {"order": self.order, "text": self.paused or self.problem or self.text, "paused": bool(self.paused),
                "problem": bool(self.paused or self.problem)}

    # ---- saying what is going on
    def say(self, text):
        self.text, self.problem = text, None

    def trouble(self, text):
        self.problem = text
        if time.time() - self.told.get(text, 0) > 60:
            self.told[text] = time.time()
            note(f"Order {self.order}: {text}", "warn", True)

    def pause(self, why, level="warn"):
        if not self.paused:
            self.paused, self.step = why, None
            note(f"Automatic delivery paused. {why}", level, True)

    def resume(self, now):
        self.paused = self.problem = None
        self.reset()
        self.grace = now + 4                             # for the mode change below
        o = ORDERS.get(self.order)
        if MISSION.state == "paused":
            return MISSION.command("flight_resume", {}, now)
        if o and S["flying"] and o["stage"] in ("at_customer", "lowering", "released"):
            if not self.over_drop(o) and MISSION.leg == "deliver" and MISSION.order == o["id"]:
                set_mode("mission")                      # the flight's last item: hold above the drop spot
            elif not (mode_is("mission") or mode_is("hold")):
                set_mode("hold")
        note("Automatic delivery continues.", "info", True)

    # ---- an operator in control sends the drone
    def send(self, order_id, leg, now):
        o = ORDERS.get(order_id)
        busy = ORDERS.active() or next((x for x in ORDERS.list if x["stage"] == "waiting"), None)
        if not o or leg not in ("deliver", "return"):
            return note("That order or flight doesn't exist", "warn", True)
        if leg == "deliver" and (o["stage"] not in ("placed", "accepted", "waiting") or S["flying"]):
            return note("The drone can only be sent to the customer from the restaurant's pad", "warn", True)
        if leg == "deliver" and busy and busy["id"] != order_id:
            return note(f"Order {busy['id']} is in progress. Finish or cancel it first.", "warn", True)
        if leg == "return" and (o["stage"] not in ("at_customer", "lowering", "released") or not S["flying"]):
            return note("The drone can only be brought back from above the customer", "warn", True)
        self.order, self.paused, self.problem = order_id, None, None
        self.reset()
        self.manual = {"order": order_id, "leg": leg, "until": now + 40}
        if o["stage"] == "placed":
            ORDERS.set_stage(order_id, "accepted", by="operator")

    def manual_tick(self, now):
        m, o = self.manual, ORDERS.get(self.manual["order"])
        if not o or o["stage"] in CLOSED or now > m["until"]:
            self.manual = None
            return note("The drone was not sent. " + MISSION.message, "warn", True)
        self.say("Sending the drone by hand.")
        if self.flight_ready(o, m["leg"], now):
            self.manual = None
            MISSION.begin_start(now)                     # says so itself if something is in the way

    # ---- which order
    def pick(self, now):
        """The order in the air, else the one waiting for its customer, else the oldest this drone can serve."""
        with LOCK:
            orders = list(reversed(ORDERS.list))
        for stages in (IN_FLIGHT, ("waiting",), ("accepted",), ("placed",)):
            for o in orders:
                if o["stage"] in stages and (stages[0] not in ("accepted", "placed") or
                                             (now - o["placedAt"] < ORDER_GOOD_S and not not_at_restaurant(o))):
                    return o
        return None

    def tick(self, now):
        if V["hb"] is None or now - V["hb"] > STALE or S["lat"] is None or S["alt_m"] is None:
            return                                       # the winch stops by itself; the drone holds or flies its mission
        old = ORDERS.get(MISSION.order) if MISSION.order else None
        if old and old["stage"] in ("cancelled", "missed") and MISSION.state == "ready" and not S["flying"]:
            MISSION.clear(now)                           # never leave a called-off flight on the drone
        if self.manual:
            return self.manual_tick(now)
        o = self.pick(now)
        if (o and o["id"]) != self.order:
            self.order, self.paused, self.problem, self.told = o and o["id"], None, None, {}
            self.reset()
        if not o:
            return self.say("Waiting for orders.")
        if not self.paused:
            getattr(self, "on_" + o["stage"])(o, now)

    # ---- on the pad
    def on_placed(self, o, now):
        ORDERS.set_stage(o["id"], "accepted", by="auto")

    def on_accepted(self, o, now):
        if ARGS.load_seconds <= 0:
            return self.say("Waiting for an operator to take control and send the drone.")
        if now - o["updatedAt"] < ARGS.load_seconds:
            return self.say("The kitchen is packing and loading the food.")
        if self.pad_is_free():
            self.flight_ready(o, "deliver", now)         # once it is checked, Orders.open_window calls the customer

    def on_waiting(self, o, now):
        if MISSION.order == o["id"] and MISSION.state in ("starting", "running"):
            return self.say("Taking off.")               # armed by this flight, not by somebody else
        if not self.pad_is_free() or not self.flight_ready(o, "deliver", now):
            return
        if not o.get("hereAt"):
            return self.say("The drone waits on the pad. It takes off when the customer presses \u201cI'm at my marker\u201d.")
        if now - o["hereAt"] > PRESS_GOOD_S:
            return self.trouble("The customer pressed a while ago and may have left the marker. Call them, then send the drone by hand, or cancel.")
        self.start(now)

    def pad_is_free(self):
        if S["flying"] or S["armed"] or PILOT["takeoff"]:
            self.trouble("Somebody is flying the drone. The delivery goes on when it is back on the pad, disarmed.")
            return False
        return True

    # ---- flights
    def flight_ready(self, o, leg, now):
        """Put this flight on the drone if it isn't there. True once it is checked and may start."""
        if MISSION.order == o["id"] and MISSION.leg == leg:
            if MISSION.state == "ready":
                return True
            if MISSION.state == "error":
                self.trouble(MISSION.message)
        if MISSION.busy():
            return False
        if MISSION.leg == "plan" and MISSION.state == "ready" and leg == "deliver" and not self.manual:
            self.trouble("A planned mission is loaded on the drone. Fly it or clear it on the pilot site.")
            return False
        if (S["gps_fix"] or 0) < 3:
            self.trouble("Waiting for a GPS fix.")
            return False
        if now >= self.upload_at:
            self.upload_at = now + 8
            MISSION.upload(o["id"], leg, now)
        return False

    def start(self, now):
        if now < self.start_at:
            return
        b = MISSION.blockers()
        if b:
            return self.trouble("The flight can't start: " + b[0])
        if self.starts >= 3 and MISSION.leg == "deliver":
            return self.trouble("The drone didn't start after 3 tries. Its messages say why.")
        self.starts += 1
        self.start_at = now + 15                         # longer than a start attempt takes
        if self.starts == 4:
            note("The drone won't start its flight back. Take control, or use the RC transmitter.", "critical", True)
        MISSION.begin_start(now)

    def on_to_customer(self, o, now):
        self.follow(now)
        if MISSION.state == "idle" and S["flying"] and self.over_drop(o):      # the bridge was restarted on the way
            ORDERS.set_stage(o["id"], "at_customer", by="drone")

    def on_returning(self, o, now):
        self.follow(now)
        pad = landing_pad(o)
        if MISSION.state == "idle" and not S["armed"] and ground_dist(S["lat"], S["lon"], *pad) < 6:
            ORDERS.set_stage(o["id"], "done", by="drone")

    def follow(self, now):
        if MISSION.state in ("error", "paused"):
            self.trouble(MISSION.message)
        else:
            self.say(MISSION.message if MISSION.state == "running" else "The drone is flying.")

    # ---- above the customer
    def over_drop(self, o):
        d = o["drop"]
        return ground_dist(S["lat"], S["lon"], d["lat"], d["lng"]) < 4 and abs((S["alt_m"] or 0) - hover_height(o)) < 2

    def rope(self, now):
        """Metres of rope out, or None when nothing fresh says so."""
        if is_px4():
            pose = TWIN["pose"] or {}
            return pose.get("tether_m") if "winch" in TWIN["controls"] and now - (TWIN["at"] or 0) < 2 else None
        return S["tether_m"] if now - R["tether_at"] < 3 else None

    def steady(self, o, now):
        """Still holding above the marker, with nobody else flying?"""
        if not S["flying"]:
            self.pause("The drone is no longer in the air.", "critical")
        elif now < self.grace:
            return False
        elif not (mode_is("mission") or mode_is("hold")):
            self.pause(f"The drone was switched to {S['mode']}.")
        elif not self.over_drop(o):
            if self.part("drift", now)["at"] < now - 5:
                self.pause("The drone is no longer above the drop spot.", "critical")
        else:
            return True
        return False

    def part(self, key, now, rope=None):
        if not self.step or self.step["key"] != key:
            self.step = {"key": key, "at": now, "best": rope, "moved": now}
        return self.step

    def cut(self, o):
        """The theft alert for this order, if the rope was cut."""
        with LOCK:
            return next((a for a in ALERTS.list if a["kind"] == "tether_pull" and a["order"] == o["id"]), None)

    def after_cut(self, a, o, now):
        if now - a["at"] < EVIDENCE_S:
            return self.say("Rope cut: somebody pulled it. Taking photographs, then flying home.")
        self.go_home(o, now)

    def go_home(self, o, now):
        self.say("Flying back to the restaurant.")
        if self.flight_ready(o, "return", now):
            self.start(now)

    def run_winch(self, direction, p, rope, now):
        """Keep the winch running and notice when it isn't moving. False once the delivery had to be paused."""
        sign = 1 if direction == "lower" else -1
        if (rope - p["best"]) * sign > 0.05:
            p.update(best=rope, moved=now)
        if now - p["moved"] > STALL_S or now - p["at"] > WINCH_LIMIT_S:
            drive_winch("hold", now)
            self.pause(f"The winch stopped moving with {rope:.1f} m of rope out. The drone is holding.", "critical")
            return False
        if not drive_winch(direction, now):
            self.pause("This drone's winch can't be driven from here.", "critical")
            return False
        return True

    def rope_or_pause(self, now):
        rope = self.rope(now)
        if rope is None and self.part("no-rope", now)["at"] < now - 5:
            self.pause("The drone doesn't report how much rope is out, so the box can't be moved safely.", "critical")
        return rope

    def on_at_customer(self, o, now):
        self.say("Above the marker. The box goes down in a moment.")
        if self.steady(o, now) and now - self.part("settle", now)["at"] >= SETTLE_S:
            ORDERS.set_stage(o["id"], "lowering", by="auto")

    def on_lowering(self, o, now):
        a = self.cut(o)
        if a:
            return self.after_cut(a, o, now)
        if not self.steady(o, now):
            return
        rope = self.rope_or_pause(now)
        if rope is None:
            return
        p = self.part("lower", now, rope)
        down = S["alt_m"] - (hover_height(o) - ARGS.hover_alt)      # from the drone to the marker: its height, less the roof's
        slack = not is_px4() and now - R["tension_at"] < 3 and (S["tension_kg"] or 0) < SLACK_KG and rope >= max(1.0, down - 3)
        if slack or rope >= down + 0.5 or (rope >= down - 0.5 and now - p["moved"] > 4):
            drive_winch("hold", now)
            note(f"Order {o['id']}: the box is down, {rope:.1f} m of rope out"
                 + (", rope slack." if slack else f" for a marker {down:.1f} m below."), "ok", True)
            return ORDERS.set_stage(o["id"], "released", by="auto")
        self.say("Lowering the box.")
        self.run_winch("lower", p, rope, now)

    def on_released(self, o, now):
        a = self.cut(o)
        if a:
            return self.after_cut(a, o, now)
        if now - o["updatedAt"] < RELEASE_S:
            return self.say("The box is on the marker. The bag comes free.")
        rope = self.rope(now)
        if rope is not None and rope <= 0.3:
            return self.go_home(o, now)
        if not self.steady(o, now):
            return
        rope = self.rope_or_pause(now)
        if rope is None:
            return
        if not o.get("raising"):
            with LOCK:
                o["raising"] = True
                ORDERS.save()
        self.say("Raising the empty box.")
        self.run_winch("raise", self.part("raise", now, rope), rope, now)


AUTO = Dispatcher()
IMAGE_MAGIC = {b"\xff\xd8\xff": "jpg", b"\x89PNG": "png"}


# ================================================================ HTTP: pages, orders, alerts
STATIC = {"operator": HERE, "customer": REPO / "customer", "pilot": REPO / "pilot"}
TYPES = {".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8",
         ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".json": "application/json",
         ".webmanifest": "application/manifest+json", ".ico": "image/x-icon", ".glb": "model/gltf-binary"}
PRIVATE = re.compile(r"(^|/)(data|tests|__pycache__)(/|$)|\.(py|txt|pyc|log|md)$", re.I)       # never served


class Http(BaseHTTPRequestHandler):
    server_version = "PayraBridge"

    def log_message(self, *a):
        pass

    def reply(self, code, body=b"", ctype="application/json", headers=()):
        if isinstance(body, (dict, list)):
            body = json.dumps(body, allow_nan=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        for k, v in headers:
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def body(self, limit):
        """The request body as JSON, or None. It is always read off the wire first: answering before the
        sender has finished makes Windows drop the connection instead of delivering the answer."""
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            n = 0
        if n > 16_000_000:
            self.close_connection = True
            return None
        raw = self.rfile.read(n) if n > 0 else b""
        if not raw or n > limit:
            return None
        try:
            return json.loads(raw)
        except Exception:
            return None

    def key_ok(self, header, key):
        return secrets.compare_digest(self.headers.get(header, "").encode(), key.encode())

    def do_GET(self):
        path = self.path.split("?", 1)[0].split("#", 1)[0]
        if path == "/":
            return self.reply(302, headers=[("Location", "/pilot/")])
        if path == "/api/hello":
            return self.reply(200, {"payra": True, "version": VERSION, "pad": PAD, "ws_port": ARGS.ws_port,
                                    "hover_alt": ARGS.hover_alt, "via": LINK["via"],
                                    "linked": V["hb"] is not None and time.time() - V["hb"] < LINK_TIMEOUT})
        m = re.fullmatch(r"/api/orders/([A-Za-z0-9-]{3,24})", path)
        if m:
            o = ORDERS.for_customer(m.group(1))
            return self.reply(200, o) if o else self.reply(404, {"error": "No such order."})
        m = re.fullmatch(r"/api/alerts/([0-9a-f-]+)/((?:photo|evidence)-[0-9]+\.[a-z]+)", path)
        if m:
            if not self.key_ok("X-Operator-Key", TOKEN):
                return self.reply(403, {"error": "Operator key needed."})
            f = ALERTS.photo(m.group(1), m.group(2))
            return self.reply(200, f.read_bytes(), TYPES[f.suffix]) if f else self.reply(404, {"error": "No such photo."})
        parts = [p for p in path.split("/") if p]
        if parts and parts[0] in STATIC and ".." not in parts and not PRIVATE.search("/".join(parts[1:])):
            root = STATIC[parts[0]].resolve()
            f = root.joinpath(*parts[1:]).resolve()
            if f.is_dir():
                if not path.endswith("/"):
                    return self.reply(302, headers=[("Location", path + "/")])
                f = f / "index.html"
            if f.is_file() and (root == f or root in f.parents):
                return self.reply(200, f.read_bytes(), TYPES.get(f.suffix.lower(), "application/octet-stream"))
        self.reply(404, {"error": "Not found."})

    do_HEAD = do_GET

    def do_POST(self):
        path = self.path.split("?", 1)[0]
        if path == "/api/orders":
            raw = self.body(64_000)
            if raw is None:
                return self.reply(400, {"error": "Send the order as JSON."})
            order, why = ORDERS.add(raw)
            return self.reply(201, {"id": order["id"], "stage": order["stage"]}) if order else self.reply(409 if "taken" in why else 400, {"error": why})
        m = re.fullmatch(r"/api/orders/([A-Za-z0-9-]{3,24})/cancel", path)
        if m:
            self.body(1000)
            ok = ORDERS.set_stage(m.group(1), "cancelled", by="customer")
            return self.reply(200 if ok else 409, {"cancelled": ok})
        m = re.fullmatch(r"/api/orders/([A-Za-z0-9-]{3,24})/here", path)
        if m:
            self.body(1000)
            ok, why = ORDERS.here(m.group(1))
            return self.reply(200 if ok else 409, {"ok": ok, "error": why})
        if path == "/api/alerts":
            raw = self.body(16_000_000)
            if not self.key_ok("X-Payra-Drone-Key", DRONE_KEY):
                return self.reply(403, {"error": "Drone key needed."})
            if not isinstance(raw, dict):
                return self.reply(400, {"error": "Send the alert as JSON."})
            photos = []
            for b64 in (raw.get("photos") or [])[:12]:
                try:
                    data = base64.b64decode(b64, validate=True)
                except Exception:
                    continue
                ext = next((e for magic, e in IMAGE_MAGIC.items() if data.startswith(magic)), None)
                if ext and len(data) <= 4_000_000:
                    photos.append((ext, data))
            raw["source"] = "the drone's camera computer"
            alert = ALERTS.add(raw, photos)
            return self.reply(201, {"id": alert["id"], "photos": len(alert["photos"])}) if alert else self.reply(200, {"duplicate": True})
        m = re.fullmatch(r"/api/alerts/([0-9]{8}-[0-9]{6}-[0-9a-f]{4})/evidence", path)
        if m:
            raw = self.body(16_000_000)
            if not self.key_ok("X-Payra-Drone-Key", DRONE_KEY):
                return self.reply(403, {"error": "Drone key needed."})
            if not isinstance(raw, dict):
                return self.reply(400, {"error": "Send the evidence as JSON."})
            crops = []
            for b64 in (raw.get("photos") or [])[:8]:
                try:
                    data = base64.b64decode(b64, validate=True)
                except Exception:
                    continue
                ext = next((e for magic, e in IMAGE_MAGIC.items() if data.startswith(magic)), None)
                if ext and len(data) <= 4_000_000:
                    crops.append((ext, data))
            alert = ALERTS.add_evidence(m.group(1), raw, crops)
            return self.reply(201, {"id": alert["id"], "evidence": len(alert["evidence"])}) if alert else self.reply(404, {"error": "No such alert."})
        self.body(1000)
        self.reply(404, {"error": "Not found."})


# ================================================================ WebSocket: pilot site, operator console, digital twin
def release_control(ws, why):
    if CONTROL["ws"] is ws:
        name = CONTROL["name"]
        CONTROL.update(ws=None, id=None, name=None, since=None)
        note(f"{name} {why}.", "info")


def twin_send(obj):
    """A command for a simulator twin (only what it offered in twin_hello's 'controls'). From any thread."""
    ws = TWIN["ws"]
    if ws is None or loop is None:
        return False
    try:
        asyncio.run_coroutine_threadsafe(ws.send(json.dumps(obj)), loop)
        return True
    except Exception as e:
        print("[TWIN ERROR]", e)
        return False


def twin_input(ws, c):
    """A digital twin reporting what it thinks. Only from a signed-in client."""
    cmd = c.get("cmd")
    now = time.time()
    if cmd == "twin_hello":
        viewer = str(c.get("viewer") or "")[:300]
        controls = tuple(k for k in (c.get("controls") or []) if k in ("winch",))      # what a simulator twin can be driven to do
        TWIN.update(ws=ws, name=str(c.get("name") or "Digital twin")[:60], since=now, at=0.0, pose=None,
                    viewer=viewer if re.match(r"https?://", viewer) else None, controls=controls)
        note(f"Digital twin connected: {TWIN['name']}" + (" (it drives the simulated winch)" if "winch" in controls else ""), "ok")
    elif cmd == "twin_state" and TWIN["ws"] is ws:
        pose = {}
        for k in ("lat", "lon", "alt_m", "heading_deg", "roll_deg", "pitch_deg", "groundspeed_mps", "tether_m"):
            v = num(c.get(k))
            if v is not None:
                pose[k] = round(v, 7 if k in ("lat", "lon") else 2)
        box = c.get("payload")                       # where the box hangs: metres north, east, down of the drone
        if isinstance(box, dict):
            box = {k: num(box.get(k)) for k in ("dn", "de", "dd")}
            if all(v is not None and abs(v) < 50 for v in box.values()):
                pose["payload"] = {k: round(v, 3) for k, v in box.items()}
        if pose.get("lat") is not None and not valid_point(pose["lat"], pose.get("lon")):
            return
        pose["health"] = c.get("health") if c.get("health") in ("ok", "warn", "fault") else "ok"
        pose["note"] = str(c.get("note") or "")[:120]
        TWIN.update(pose=pose, at=now)
    elif cmd == "twin_event" and TWIN["ws"] is ws:
        level = c.get("level") if c.get("level") in ("info", "warn", "critical") else "info"
        note(f"Twin: {str(c.get('text') or '')[:200]}", level)


async def handle_client(ws):
    clients.add(ws)
    sid = secrets.token_hex(3)
    SESSIONS[ws] = sid
    fails = 0
    try:
        await ws.send(json.dumps({"type": "hello", "version": VERSION, "features": FEATURES, "stages": STAGES, "you": sid,
                                  "limits": {"cruise_alt": ARGS.cruise_alt, "hover_alt": ARGS.hover_alt, "speed": ARGS.speed,
                                             "max_alt": MAX_ALT, "nudge_speed": ARGS.nudge_speed, "max_goto": ARGS.max_goto,
                                             "pad_radius": ARGS.pad_radius}}))
        await ws.send(json.dumps({"type": "auth", "ok": False}))
        await ws.send(json.dumps(snapshot(), allow_nan=False))
        async for raw in ws:
            try:
                c = json.loads(raw)
            except Exception:
                continue
            if not isinstance(c, dict):
                continue
            cmd = c.get("cmd")
            if cmd == "auth":
                if secrets.compare_digest(str(c.get("token", "")).encode(), TOKEN.encode()):
                    operators.add(ws)
                    fails = 0
                    await ws.send(json.dumps({"type": "auth", "ok": True, "attempt": True}))
                    with LOCK:
                        await ws.send(json.dumps({"type": "orders", "orders": ORDERS.list}))
                        await ws.send(json.dumps({"type": "alerts", "alerts": ALERTS.list}))
                    await ws.send(json.dumps(MISSION.status(), allow_nan=False))
                else:
                    fails += 1
                    operators.discard(ws)
                    await asyncio.sleep(1)                       # slow down guessing
                    await ws.send(json.dumps({"type": "auth", "ok": False, "attempt": True, "left": MAX_AUTH_FAILS - fails}))
                    if fails >= MAX_AUTH_FAILS:
                        await ws.close(code=1008, reason="too many wrong keys")
                        break
            elif cmd == "logout":
                operators.discard(ws)
                release_control(ws, "signed out and released control")
                await ws.send(json.dumps({"type": "auth", "ok": False, "logout": True}))
            elif ws not in operators:
                await ws.send(json.dumps({"type": "text", "level": "warn", "text": "View only. Sign in with the operator key to use controls."}))
            elif cmd == "control_take":
                name = re.sub(r"[^\w .'-]", "", str(c.get("name") or "Pilot"))[:30] or "Pilot"
                if CONTROL["ws"] not in (None, ws) and not c.get("force"):
                    await ws.send(json.dumps({"type": "text", "level": "warn", "text": f"{CONTROL['name']} has control.", "t": time.time()}))
                else:
                    before = CONTROL["name"] if CONTROL["ws"] not in (None, ws) else None
                    CONTROL.update(ws=ws, id=sid, name=name, since=time.time())
                    note(f"{name} took control" + (f" from {before}" if before else "") + ".", "warn" if before else "info")
            elif cmd == "control_release":
                release_control(ws, "released control")
            elif cmd in ("twin_hello", "twin_state", "twin_event"):
                twin_input(ws, c)
            else:
                cmd_q.put((time.time(), c, sid))
    except Exception:
        pass
    finally:
        clients.discard(ws)
        operators.discard(ws)
        SESSIONS.pop(ws, None)
        release_control(ws, "lost connection; control released")
        if TWIN["ws"] is ws:
            note(f"Digital twin disconnected: {TWIN['name']}", "warn")
            TWIN.update(ws=None, name=None, viewer=None, pose=None, at=0.0, since=None, controls=())


# ================================================================ finding and following the drone
class LinkLost(Exception):
    pass


class MissionPlannerLink(mavutil.mavfile):
    """MAVLink through Mission Planner's built-in web server. Mission Planner keeps the radio; every
    message it hears from the drone is passed to us, and what we write is passed on to the drone."""

    def __init__(self, host, port):
        from websockets.sync.client import connect
        url = f"ws://{host}:{port}/websocket/raw"
        options = dict(open_timeout=3, ping_interval=None, compression=None, max_size=None, max_queue=512)
        for extra in (dict(legacy=True, proxy=None), dict(proxy=None), {}):     # newest websockets first
            try:
                self.ws = connect(url, **extra, **options)
                break
            except TypeError:                        # an older websockets without that setting
                continue
        mavutil.mavfile.__init__(self, None, f"mp:{host}:{port}", source_system=ARGS.mav_sysid, source_component=ARGS.mav_compid)

    def select(self, timeout):
        return True                                  # recv() itself waits for the next frame

    def recv(self, n=None):
        try:
            data = self.ws.recv(timeout=0.02)
        except TimeoutError:
            return b""
        return bytes(data) if isinstance(data, (bytes, bytearray)) else data.encode("latin-1")

    def write(self, buf):
        self.ws.send(bytes(buf))

    def close(self):
        try:
            self.ws.close()
        except Exception:
            pass


def port_open(host, port):
    try:
        socket.create_connection((host, port), timeout=0.3).close()
        return True
    except OSError:
        return False


def udp_port_free(port):
    """Is nobody else listening on this UDP port? Binding it anyway (pymavlink allows sharing) would split
    the drone's messages between us and, say, Mission Planner."""
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            s.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        s.bind(("0.0.0.0", port))
        return True
    except OSError:
        return False
    finally:
        s.close()


def candidates():
    """Places to look for the drone, in the order they are tried: (device, baud, label, kind)."""
    out, eps = [], list(ARGS.endpoints)
    i = 0
    while i < len(eps):
        e = eps[i]
        baud = None
        if i + 1 < len(eps) and eps[i + 1].isdigit():
            baud, i = int(eps[i + 1]), i + 1
        i += 1
        if e == "mp" or e.startswith("mp:"):
            bits = e.split(":")
            host = bits[1] if len(bits) > 1 and bits[1] else "127.0.0.1"
            port = int(bits[2]) if len(bits) > 2 else MP_PORT
            out.append((f"{host}:{port}", None, "Mission Planner" + ("" if host in ("127.0.0.1", "localhost") else f" at {host}"), "mp"))
        elif e.startswith("udp:"):
            rest = e[4:]
            out.append(("udpin:" + (rest if ":" in rest else "0.0.0.0:" + rest), None, "UDP " + rest, "udp"))
        elif e.startswith(("tcp:", "udpin:", "udpout:")):
            out.append((e, None, e, "tcp" if e.startswith("tcp") else "udp"))
        else:
            for b in ([baud] if baud else [57600, 115200, 921600]):
                out.append((e, b, f"{e} at {b}", "serial"))
    if out:
        return out
    if port_open("127.0.0.1", MP_PORT):
        out.append((f"127.0.0.1:{MP_PORT}", None, "Mission Planner", "mp"))
    if udp_port_free(14550):
        out.append(("udpin:0.0.0.0:14550", None, "UDP 14550", "udp"))
    out.append(("tcp:127.0.0.1:5760", None, "TCP 5760", "tcp"))
    try:
        from serial.tools import list_ports
        for p in list_ports.comports():
            for b in (115200, 57600, 921600):
                out.append((p.device, b, f"{p.device} at {b}", "serial"))
    except Exception:
        pass
    return out


def open_link(dev, baud, kind):
    if kind == "mp":
        host, port = dev.rsplit(":", 1)
        return MissionPlannerLink(host, int(port))
    return mavutil.mavlink_connection(dev, baud=baud or 57600, source_system=ARGS.mav_sysid,
                                      source_component=ARGS.mav_compid, retries=1)


def find_vehicle():
    while True:
        for dev, baud, label, kind in candidates():
            LINK.update(state="searching", label=label, via=None)
            c = None
            try:
                c = open_link(dev, baud, kind)
                end = time.time() + 2.5
                while time.time() < end:
                    m = c.recv_match(type="HEARTBEAT", blocking=True, timeout=0.5)
                    if m and m.type not in (mav.MAV_TYPE_GCS, mav.MAV_TYPE_ONBOARD_CONTROLLER) and m.autopilot != mav.MAV_AUTOPILOT_INVALID:
                        LINK.update(state="connected", label=label, via=kind)
                        print(f"[LINK] Drone found on {label}")
                        return c
            except Exception as e:
                if ARGS.endpoints:
                    print(f"[LINK] {label}: {e}")
            if c is not None:
                try:
                    c.close()
                except Exception:
                    pass
        time.sleep(0.5)


def order_clock():
    """Close hand-off windows on time, with or without a drone connected."""
    while True:
        try:
            ORDERS.expire(time.time())
        except Exception as e:
            print("[ORDERS]", e)
        time.sleep(1)


def reader():
    """The MAVLink thread: everything that touches the drone happens here, in order."""
    global conn
    while True:
        try:
            conn = find_vehicle()
            V.update(sys=None, comp=None, hb=None, firmware=None)
            last_hb = 0.0
            started = time.time()
            while True:
                m = conn.recv_match(blocking=True, timeout=0.05)
                if m is not None:
                    handle(m)
                now = time.time()
                if now - last_hb >= 1:
                    last_hb = now
                    conn.mav.heartbeat_send(mav.MAV_TYPE_GCS, mav.MAV_AUTOPILOT_INVALID, 0, 0, mav.MAV_STATE_ACTIVE)
                if (V["hb"] is None and now - started > LINK_TIMEOUT) or (V["hb"] is not None and now - V["hb"] > LINK_TIMEOUT):
                    raise LinkLost()
                while V["sys"] is not None:
                    try:
                        run_command(cmd_q.get_nowait())
                    except queue.Empty:
                        break
                if V["sys"] is not None:
                    winch_tick(now)
                    pilot_tick(now)
                    MISSION.tick(now)
                    AUTO.tick(now)
        except LinkLost:
            note("Contact with the drone was lost. Looking for it again.", "critical")
        except Exception as e:
            print("[LINK ERROR]", repr(e))
            if not isinstance(e, (ConnectionError, OSError)) and "ConnectionClosed" not in type(e).__name__:
                traceback.print_exc()
        LINK.update(state="searching", label=None, via=None)
        try:
            conn.close()
        except Exception:
            pass
        conn = None
        PILOT.update(takeoff=None, goto=None, nudge_live=False)
        MISSION.on_link(time.time())
        time.sleep(1)


async def main():
    global loop
    loop = asyncio.get_running_loop()
    http = ThreadingHTTPServer((ARGS.host, ARGS.http_port), Http)
    threading.Thread(target=http.serve_forever, daemon=True).start()
    threading.Thread(target=reader, daemon=True).start()
    threading.Thread(target=order_clock, daemon=True).start()
    print("=" * 66)
    print("PAYRA OPERATIONS BRIDGE", VERSION)
    print("=" * 66)
    print(f"Pilot site       : http://localhost:{ARGS.http_port}/pilot/")
    print(f"Operator console : http://localhost:{ARGS.http_port}/operator/")
    print(f"Customer site    : http://localhost:{ARGS.http_port}/customer/")
    print(f"Operator key     : {TOKEN}   ({TOKEN_FROM})")
    print(f"Drone key        : {DRONE_KEY}   ({DRONE_KEY_FROM})")
    print(f"MAVLink identity : system {ARGS.mav_sysid}, component {ARGS.mav_compid}")
    print("Looking for the drone on: " + ", ".join(c[2] for c in candidates()[:6]))
    if not ARGS.endpoints and not udp_port_free(14550):
        print("UDP 14550 is held by another program (Mission Planner?), so it is not shared.")
    print("=" * 66)
    async with websockets.serve(handle_client, ARGS.host, ARGS.ws_port, max_size=262_144):
        while True:
            try:
                await broadcast(json.dumps(snapshot(), allow_nan=False))
            except Exception as e:
                print("[WS LOOP ERROR]", e)
            await asyncio.sleep(1 / STATE_HZ)


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        print("\nBridge stopped.")
