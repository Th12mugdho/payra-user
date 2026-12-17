# Payra operations

The operator's side of Payra: a bridge program that talks to the drone, and two pages that talk to the
bridge: the **pilot site** (fly the drone, plan missions) and the **operator console** (deliveries).

```
Flight controller ──MAVLink──▶ payra_bridge.py ──WebSocket :8765──▶ pilot site       (../pilot/)
 (USB, radio, UDP, TCP,              │                          ├──▶ operator console (index.html)
  or through Mission Planner)        │                          └──▶ a digital twin   (twin_example.py)
                                     └──HTTP :8080──▶ the pages, customer orders, anti-theft alerts
```

| File | What it is |
|---|---|
| `payra_bridge.py` | The bridge. Runs on the operator's laptop. |
| `../pilot/` | The pilot site: a ground-control station in the browser. |
| `index.html`, `js/console.js`, `css/operator.css` | The operator console. Shares its look and map code with `../customer/`. |
| `sim_drone.py` | A pretend drone that speaks MAVLink (ArduCopter by default, `--px4` for PX4), for demonstrations and tests without the aircraft. |
| `gz_twin.py` | The Gazebo digital twin: joins the team's PX4 + Gazebo simulation (Design Approach B) to the bridge. |
| `twin_example.py` | A minimal digital twin: the template for connecting another one. |
| `payra_alert.py` | For the drone's Raspberry Pi: sends theft photographs to the bridge. |
| `tests/test_bridge.py`, `tests/test_gz_twin.py` | End-to-end tests of the bridge and of the Gazebo twin, against the pretend drone. |
| `../customer/js/drone3d.js`, `../customer/assets/payra/` | The drone in 3D, shared by all three sites (see [The drone in 3D](#the-drone-in-3d)). |

## Try it without a drone

```bash
pip install -r requirements.txt
python sim_drone.py --fast 4          # terminal 1: the pretend drone
python payra_bridge.py                # terminal 2: the bridge finds it on TCP 5760
```

Open <http://localhost:8080>: it opens the pilot site. Click **Take control** and enter the operator
key the bridge printed. Then take off, fly with the keyboard, plan a mission.

For deliveries, open <http://localhost:8080/operator/> (or **Operator console** in the pilot site's
settings), and <http://localhost:8080/customer/> in another tab: sign in (`admin` / `admin`), set a drop
spot and place an order. It appears in the console and flies by itself once the customer presses "I'm at my
marker". Type `theft` and Enter in
the pretend drone's terminal to see an anti-theft alert arrive.

## The pilot site

`http://<bridge>:8080/pilot/`. Dark, map-first, built for a laptop beside the field; it also works on a
tablet and, cut down, on a phone.

| Where | What |
|---|---|
| Top bar | Vehicle (firmware, frame, link), **flight mode** (the modes that make sense for the autopilot in use), **Go to** (search a place or coordinates, saved places, home, the drone's pad, restaurants), **Missions** (the saved library, import and export), GPS, RC link, battery, vehicle link, **Take control**, messages, settings |
| Under the bar | The status in one line: what the drone is doing, or what stops it from flying |
| Left rail | Take off, Return, Arm / Disarm, Hover, Land, Lower / Raise the box (only while held), Keyboard, Plan |
| Map | Satellite or streets. Right-click (long-press) for **Fly here**, **Add waypoint**, **Save place**, copy coordinates |
| Bottom | Video (Mission Planner's HUD or any MJPEG/image address), attitude, compass with home and waypoint bearings, height, speeds, distances, throttle, tether, and the keyboard pad |
| Bottom right | The drone in 3D (the team's Gazebo model), with the digital twin beside it. Buttons switch the camera (behind, beside, above) and enlarge the view |

**Control.** Anyone with the page open can watch. Flying needs the operator key and then **Take
control**; one station holds control at a time, and every action that moves the drone asks for a
hold-to-confirm first. Keyboard flying (ArduPilot only): W S forward and back, A D sideways, Q E turn,
R F up and down, Space hover. The drone holds still the moment keys are released or the page loses
focus.

**Missions.** Open **Plan**, click the map to add waypoints, drag them, change each one's type
(waypoint, loiter, land, speed change), height and wait. The panel shows length, time and the battery
it would use. **Survey** draws a lawnmower grid over an area from the height, the camera's field of
view and the overlap. **Send to drone** uploads the mission and reads it back; **Start** is only offered
once the two match. Missions are saved in the browser's library, and read and written as Mission
Planner `.waypoints` files (QGC WPL 110), so a plan can move between the two either way.

## Through Mission Planner

Mission Planner can keep the radio, and the bridge can fly the same drone through it, with nothing
extra to install: Mission Planner has a web server built in (port 56781), and the bridge reads and
writes the drone's MAVLink through its `/websocket/raw` socket.

```bash
python payra_bridge.py mp                  # Mission Planner on this computer
python payra_bridge.py mp:192.168.1.20     # on another computer
python payra_bridge.py                     # with no arguments, Mission Planner is tried first if it is running
```

Mission Planner and the pilot site then show the same drone, and either can fly it. The bridge uses
its own MAVLink identity (system 255, component 191; Mission Planner is 190), so the autopilot sees
two ground stations. The video panel can show Mission Planner's HUD (`/hud.jpg`).

To try it with no drone at all: start Mission Planner, then `python sim_drone.py --link
udpto:127.0.0.1:14550`. Mission Planner connects to it by itself; then start the bridge with `mp`.
After the pretend drone stops, Mission Planner may stop listening on 14550; press **Connect** (UDP,
14550) in Mission Planner, or restart it, before trying again.

## The drone in 3D

The pilot site, the operator console and the customer's tracking page show the drone in 3D, built
from the team's own simulation model: the Payra hexacopter with the Design Approach B payload box,
taken from the Gazebo package's SDF and STL files, every part where the SDF puts it and in the SDF's
colours. It moves with the telemetry: attitude and heading, rotors that spin up when it arms, the box
lowered on its tether and swinging under the drone, and the ground passing below. Over the drop spot
the customer sees their own ArUco marker on the ground. Drag to turn the view, scroll to zoom,
double-click to reset.

The model is made once, from the simulation package, by

```bash
pip install trimesh fast-simplification
python tools/build_drone_model.py "D:/Claude Code/Payra"              # Approach B; --approach A for the other
```

which writes `customer/assets/payra/payra-b.glb` (thinned from 1.1 million triangles to about 43 000,
1.6 MB) and `payra-b.json` (rotor positions and directions, winch anchor, box size). Run it again when
the CAD changes.

The 3D library (three.js 0.160) is loaded from the jsDelivr CDN the first time a page needs it.
Without internet, or without WebGL, each page keeps its 2D drawing instead.

## Digital twin

### The Gazebo simulation as the twin

`gz_twin.py` joins the team's PX4 + Gazebo simulation of Design Approach B to the bridge. Gazebo knows
what telemetry cannot tell: where the drone really is (not where its estimator thinks it is), how
much tether the winch has paid out, and where the box swings. The twin reports all three, and the
pilot site shows one drone (no box; the operator and customer sites keep it) and draws the Gazebo
drone only when the two disagree: as a see-through cyan drone where Gazebo puts it, once they are
more than a drone's width apart, or, when they are together but face different ways, as two heading
arrows at the drone's feet (white: the flight controller, cyan: Gazebo). A second hexacopter drawn on
top of the first reads as one drone with doubled arms, so it is never drawn there. The twin's badge
says how far apart they are, or "Heading N° off" when the headings differ by more than 10°.

On the Ubuntu machine running the simulation (`./scripts/launch_sim.sh` from the Payra package):

```bash
sudo apt install python3-gz-transport13 python3-gz-msgs10       # Gazebo Harmonic's Python bindings
pip install websockets
python3 gz_twin.py --key <operator key> --bridge ws://<bridge laptop>:8765
```

and connect the bridge to the same simulation (PX4 SITL sends MAVLink to UDP 14550:
`python payra_bridge.py udp:14550` on that machine, or forward it to the laptop).

- **Where it reads**: `/world/baylands/pose/info` for the model `payra_0` and its `delivery_payload`
  link (`--world`, `--model`, `--payload-link` to change them).
- **Lining up**: Gazebo works in metres, the map in degrees. Unless `--origin LAT,LON` is given, the
  twin lines the two up once, the first moment it has both, and never again; after that any
  difference is real disagreement. With the bridge on the same simulation, it is the estimator's error.
- **The winch**: PX4 has no winch command, so on PX4 the pages cannot drive the winch through the
  autopilot. The twin offers to drive the simulated one: while the pilot holds **Lower** or **Raise**,
  it publishes ±0.12 m/s to `/model/payra_0/winch/cmd_vel`, as the team's gamepad controller does, and
  0 when the button is let go. `--no-winch` turns this off. The winch plugin itself
  (`libFusionHexaWinch.so`) is not in the package; ours is in `tools/sim/winch` (see below).
- **Without Gazebo**: `--source fake` stands in for it, following the telemetry with a small drift and
  a simulated winch, to try the path end to end.
- **The box**: if the box is further from the drone than the tether can reach, the twin reports it as
  not attached (and raises one warning) instead of drawing a rope to it.

### Running it against the Gazebo simulation (WSL)

Tested on Windows 11 with WSL Ubuntu 24.04, Gazebo Harmonic 8.15 and PX4 built in `~/src/PX4-Autopilot`
with the Payra package's Approach B model installed (`./setup/install_model.sh full B`). Once:

```bash
bash tools/sim/install_airframe.sh        # PX4 airframe 7001 (gz_payra) and the compass fix (below), then rebuilds PX4
bash tools/sim/build_winch.sh             # the winch plugin the model asks for (below), into ~/.gz/sim/plugins
python3 -m venv --system-site-packages ~/payra-twin-venv
~/payra-twin-venv/bin/pip install websockets pymavlink pyserial
```

Then, each time (from WSL, in this repository):

```bash
bash tools/sim/run_sim_wsl.sh             # Gazebo (headless), PX4, the bridge on UDP 14550, the Gazebo twin
bash tools/sim/run_sim_wsl.sh stop
```

and open <http://localhost:8080/pilot/> in Windows (operator key `payra-sim-key`, or set `GCS_TOKEN`).
The world's origin is moved to Handi & Dum's drone pad in Dhaka (23.774219, 90.427462, a sample
restaurant in `customer/js/config.js`), so the drone starts on a restaurant's pad and GPS, the maps and
the magnetic field are Dhaka's, not Baylands Park in
California, which is where PX4's world puts it. The launcher runs a copy of the world
(`~/payra-worlds/`) and leaves PX4's file alone. `PAYRA_ORIGIN=lat,lon,elevation` picks another
place, and `PAYRA_ORIGIN=world` keeps the world's own. Flying north, east, south and west there, PX4's
heading stayed within 0.7° of Gazebo's. The launcher starts Gazebo on its own first, because the Baylands world takes longer to load than PX4
waits for it, and loads PX4's Gazebo environment (`gz_env.sh`), without which no sensor reaches PX4.

`tools/sim/7001_gz_payra` is the airframe: the six rotors where `config/payra_exact_geometry.pxh` puts
them, with their spin directions, hover throttle 0.38, reported to ground stations as a hexarotor.

What the simulation showed, flying through the pilot site and the bridge:

- Take-off, "fly here", Return and landing work; Gazebo's true position and PX4's estimate stay within
  about 1 m, and the twin lines up with the world's own origin to the seventh decimal.
- **The box hangs on the winch.** In the team's model only the winch plugin (`libFusionHexaWinch.so`,
  `fusion_hexa::TensionWinch`) ties the box to the drone, and its source is not in the package (nor
  the rope-visual, wind and box-stability plugins). `tools/sim/winch/TensionWinch.cc` is a replacement
  under the same name, reading the same `<plugin>` block of `model.full.sdf`:
  - **Rope:** taut only, pulling with stiffness 400 N/m and damping 18, up to 45 N.
  - **Drum:** pays out or reels in at the commanded speed (at most 0.15 m/s), between 0.075 m and
    10 m, and stops 0.75 s after the commands stop.
  - **Topics:** listens on `winch/cmd_vel`; publishes `winch/rope_length`, which the team's
    `winch_controller.py` reads, and `winch/tension`.

  Flown from the bridge:
  - the box went up with the drone at take-off (8.3 N on the rope: its 0.855 kg);
  - held Lower paid out 0.12 m/s, with rope, tension and the twin's tether agreeing;
  - it swung under 0.12 m in a hover, and reeled back in and landed.
- **At a 10 m hover, 10 m of tether stops the box about 0.2–0.4 m above the ground.** Height is
  measured from where the drone sits on its landing gear, and the rope leaves from under the body, so
  touching down from 10 m takes about 10.15 m of tether, or a hover about 0.4 m lower.
- **PX4's heading was 18° to 30° off Gazebo's truth, now fixed (within 0.9°).** The cause is the
  simulated compass in PX4 v1.17 + Gazebo Harmonic, for every model (the stock x500 was 29° off too).
  Gazebo's magnetometer system works out Earth's field north/east/down but, by default
  (`use_earth_frame_ned`), rotates it with the drone as if it were east/north/up. PX4's bridge only swaps
  the axes back, so the east component arrives with the wrong sign. Turned to eight headings, the
  compass always showed a declination of −14.5° where Gazebo's own magnetic table has +14.5°. PX4
  then adds the real +12.8° from its own table. In flight the estimator also pulls its field model back
  to that table, which is why the gap wandered between 18° and 30°.

  `tools/sim/px4-gz-magnetometer.patch` (applied by `install_airframe.sh`) has Gazebo use
  east/north/up (`server.config`) and converts that properly to PX4's front/right/down (`GZBridge.cpp`).
  PX4 keeps looking up the declination itself, as on the real drone.
  - **Result:** flying north, east, south and west, the heading gap stayed within 0.9°; the compass now
    shows +16° at every heading (Gazebo's table).
  - **Undo:** `git -C ~/src/PX4-Autopilot apply -R tools/sim/px4-gz-magnetometer.patch`, then
    `make px4_sitl`.

  PX4's declination parameters cannot fix this. In v1.17 `EKF2_MAG_DECL` is read only when
  `EKF2_DECL_TYPE` bit 1 is set, and that same bit overwrites it with the looked-up value. Changing the
  world's `<magnetic_field>` does nothing either: with spherical coordinates Gazebo computes the field
  itself.

### Any other twin

A twin is any program (Gazebo, Unity, a physics model) that follows the drone and reports what it
thinks the drone is doing. It connects to the bridge's WebSocket like a page does. `twin_example.py`
is a complete working one in about a hundred lines; replace its `step()` with the simulator.

```bash
python twin_example.py --key <operator key> [--bridge ws://HOST:8765] [--viewer http://HOST:PORT/]
```

1. Connect to `ws://<bridge>:8765`. The bridge sends `hello`, then telemetry as `state` messages
   (about ten a second): `lat`, `lon`, `alt_m` (above home), `heading_deg`, `roll_deg`, `pitch_deg`,
   `vn`, `ve`, `vd`, `groundspeed_mps`, `mode`, `armed`, `battery_pct` and more.
2. Sign in: `{"cmd": "auth", "token": "<operator key>"}`. Wait for `{"type": "auth", "ok": true}`.
3. Introduce the twin: `{"cmd": "twin_hello", "name": "Gazebo twin", "viewer": "http://…", "controls": ["winch"]}`.
   `viewer` is optional: the address of the twin's own 3D view, which the pilot site can open.
   `controls` is optional: `["winch"]` from a simulator that can drive its own winch; the bridge then
   sends it `{"type": "twin_winch", "dir": "lower" | "raise" | "hold"}` while the pilot holds a button.
4. Report the pose as often as it changes (up to 10 Hz is plenty):
   `{"cmd": "twin_state", "lat": …, "lon": …, "alt_m": …, "heading_deg": …, "roll_deg": …,
   "pitch_deg": …, "groundspeed_mps": …, "health": "ok" | "warn" | "fault", "note": "…"}`, and if it
   knows them `"tether_m": …` and `"payload": {"dn": …, "de": …, "dd": …}` (where the box hangs, metres
   north, east and down of the drone).
5. Raise events when something is worth a pilot's attention:
   `{"cmd": "twin_event", "level": "info" | "warn" | "critical", "text": "…"}`. They appear in the
   pilot site's messages.

The bridge adds the twin to every `state` message as `twin` (its name, pose, how old the pose is, and
`divergence_m`, the distance between twin and drone). The pilot site draws the twin as a cyan ghost on
the map and in the 3D view, and shows the divergence. One twin at a time; a new `twin_hello` replaces
the old one. A twin cannot command the drone; the most it is sent is the winch command for its own
simulated winch.

## With the real drone

```bash
python payra_bridge.py COM5 57600          # telemetry radio on Windows
python payra_bridge.py /dev/ttyACM0        # Pixhawk on USB, Linux
python payra_bridge.py udp:14550           # anything that sends MAVLink to UDP 14550
```

With no arguments it looks through Mission Planner (if it is running), then on UDP 14550 (if nothing
else holds it), on TCP 5760 and on every serial port.

The bridge is a ground station: it speaks MAVLink to the flight controller exactly as Mission Planner
and QGroundControl do. It handles **ArduPilot** (what the airframe runs) and **PX4** (what the Gazebo
simulation runs).

### Next to Mission Planner or QGroundControl

Only one program can hold a serial port. With Mission Planner, let it keep the radio and start the
bridge with `mp` (see [Through Mission Planner](#through-mission-planner)). With QGroundControl, or
without Mission Planner's web server:

- let the desktop program pass MAVLink on over UDP to the bridge, or
- put a splitter in front of both, for example
  `mavproxy.py --master=COM5 --out=udp:127.0.0.1:14550 --out=udp:127.0.0.1:14551`
  (the desktop program on 14550, `python payra_bridge.py udp:14551`).

## One delivery

Deliveries run by themselves, from the order to the landing (`Dispatcher` in `payra_bridge.py`). The operator
console has three levels:

| | Sees | Can do |
|---|---|---|
| No key | The drone | Nothing |
| Operator key | Also the orders and the anti-theft alerts | Open and acknowledge alerts |
| Operator key and **Take control** | The same | Send the drone by hand, pause and continue a delivery, bring the drone back, hold, land, disarm, cancel an order on the ground |

The bridge enforces this for everything that changes a delivery, not only the page. There is no winch
control on the console; the pilot site keeps its own.

There is no depot: every restaurant keeps its own drones on a pad. The bridge takes the pad to be where
it first sees the drone on the ground (`--pad LAT,LON` sets it). Each order is two flights; each is
uploaded to the drone, read back and compared, and only then may be started. The drone flies it on
board, so a lost link does not strand it mid-air.

| Step | What happens |
|---|---|
| New order, accepted | Accepted by itself when a drone stands on that restaurant's pad and the orders before it are finished. After `--load-seconds` (40 s) the food is **taken to be** loaded: nobody confirms it. The customer may still cancel. |
| Waiting for the customer | The flight is put on the drone; once it is checked, the customer has 5 minutes (`HANDOFF_WINDOW_S`) to press "I'm at my marker" on the site. The drone waits on the pad, so no battery is spent. The customer can no longer cancel. |
| Restaurant to customer | The press starts the flight by itself: take off from the pad, cruise, come down to the hover height above the drop spot and hold. If it can't start (a pre-flight check fails, the link is down), the bridge tries again, and tells the operators why. |
| Not received | Nobody pressed in time. The drone never left; the bridge clears its flight and the restaurant takes the food off. The food is refunded, the delivery fee is not. |
| At the customer | Hold still for 3 s, lower the box until the rope goes slack or is as long as the marker is deep, wait 8 s for the bag to come free, raise the box. |
| Customer to restaurant | Climb, cruise, land on the pad the drone took off from. The order is done. |

Things the bridge takes care of:

- **Hover height.** "10 m above the marker" is measured from the marker, but the drone measures height
  from where it took off. Payra delivers onto a rooftop or at ground level (no balconies); for a rooftop
  the customer gives the building's storeys, ground floor included, and the bridge adds them
  (`--floor-height`, 3.2 m each): a 5-storey building gives 10 + 5 × 3.2 = 26 m. It refuses an order
  without the storeys, or one whose roof would take the drone above the 61 m ceiling (15 storeys or more).
- **The flight starts at the order's restaurant.** The bridge refuses to send or start the flight to
  the customer while the drone stands more than `--pad-radius` (30 m) from the restaurant's pin, and
  says how far away it is. With one drone and several restaurants, fly it to the other restaurant first.
- **The way back is a flight plan, not "return to launch"**: it lands on the exact spot the delivery took
  off from. The autopilot's home point is also there (it moves to wherever the drone was last armed), so
  the autopilot's own failsafe return (low battery, lost link) brings it back to the restaurant too.
- **The winch** is driven on RC channel 7 as wired (`SERVO9_FUNCTION = 57`), in 0.6 s bursts that stop if
  the bridge does. ArduPilot only. Check the three PWM values (`--winch-pwm`) on the bench before trusting them.
- **When something isn't right, it stops and asks.** The winch runs only while the drone reports how much
  rope is out (the ESP32's `tether` value). No report, a rope that stops moving for 8 s, a drone that drifts
  off the drop spot, or somebody flying by hand: the winch stops, the drone holds, and the console says why
  until an operator in control continues it or brings the drone back.
- **A cut rope** (an anti-theft alert for this order): it stays 20 s for the photographs, then flies home.

Before the first flight with the real drone:

- **The loading timer checks nothing.** After 40 s the customer's press makes the drone take off, whether or
  not the food is in the box or somebody's hands are near the propellers. Run with `--load-seconds 0` and
  every flight waits for an operator in control to send it.
- **The bridge is not told whether the drone has found the marker.** The box goes down at the drop spot's
  GPS position. Nothing reports the marker over MAVLink yet.

## Anti-theft alerts

The console shows an alert the moment the bridge hears of one, with photographs, position, rope
tension and the order in flight. The bridge accepts two reports, and treats them as one alert when
they arrive within 90 seconds of each other:

1. **Over the telemetry radio**, from the ESP32: a MAVLink `STATUSTEXT` containing `PAYRA THEFT`
   (for example `PAYRA THEFT: tether cut at 7.4 kg`). Arrives at once, no photographs.
2. **Over the network**, from the Raspberry Pi: `POST /api/alerts` with the photographs (up to 12),
   each photograph's time and position (`photo_info`), and `ref`, the drone's own name for the theft:
   a retry with the same `ref` is not taken for a new alert.
3. **Later, over the network**, from the Pi: `POST /api/alerts/<id>/evidence` with up to 8 face and head
   crops and the number of people seen. The console shows them above the photographs ("Faces and heads,
   clearest first"). Detection only: nobody is identified.

The ESP32 can also report `NAMED_VALUE_FLOAT` values named `tether` (metres out) and `tension` (kg);
the console shows them live.

The drone side is in the `payra-vision` project: the ESP32 firmware (`esp32/`) and the Pi's
`pi/theft_camera.py`. `payra_alert.py` remains as a minimal sender for tests.

## Keys

| Key | Kept in | Who uses it |
|---|---|---|
| Operator key | `operator_token.txt` | The pilot site, the console and a digital twin. Without it a page only watches the drone. |
| Drone key | `drone_key.txt` | The Raspberry Pi, to post alerts. |

Both are made on the first run and printed at every start. Neither file is served or committed.
Orders and alerts are kept in `data/`.

The customer-facing parts (placing an order, reading one's own order) need no key, so run the bridge
on a network you trust. To reach it from outside, put it behind a VPN or an HTTPS tunnel.

## Tests

```bash
python tests/test_bridge.py           # the bridge against the pretend drone, ArduPilot dialect
python tests/test_bridge.py --px4     # the same in the PX4 dialect
python tests/test_gz_twin.py          # the Gazebo twin (its arithmetic, then end to end with --source fake)
python tests/test_gz_twin.py --px4
```

Each starts its own pretend drone and bridge on spare ports, so it does not disturb one already
running.

## What has and has not been tested

Tested against `sim_drone.py`: finding the drone, telemetry, the operator key, taking and handing
over control, take-off, fly here, keyboard flying, flight modes, hover, land, return, missions
(upload, read-back, start, pause, resume, end of mission), a whole delivery in both the ArduPilot and
PX4 dialects with nobody at the controls, an operator stepping in, a cut rope, the winch, alerts with photographs, the digital-twin messages, and the pilot site,
console and customer pages driving all of it in a real browser. Also through a real Mission Planner
on Windows with the pretend drone behind it: Mission Planner found the drone by itself, and the
bridge flew take-off, fly here, keyboard flying, a mission and the return through it, while Mission
Planner showed the same flight.

The Gazebo twin's arithmetic (frames, lining up, tether, box) and its whole path through the bridge,
including the winch, are tested with its stand-in for Gazebo. The 3D view was checked in a browser on
all three sites.

Against the team's PX4 + Gazebo simulation (Approach B, WSL): the bridge flying it from the pilot
site, and `gz_twin.py` reading the real Gazebo poses (see above for what it found).

Not tested: a real flight controller, real ArduPilot firmware or its SITL, a real radio,
QGroundControl alongside, and a full delivery (order to drop) flown in Gazebo. The pretend drone follows the MAVLink the bridge
sends, which proves the two agree with each other, not that the autopilot agrees with both. **Fly it
in SITL first (Mission Planner: Simulation tab, Multirotor, then `python payra_bridge.py mp`), then on
the bench with the propellers off.**
