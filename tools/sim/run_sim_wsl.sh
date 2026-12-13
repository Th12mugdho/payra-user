#!/usr/bin/env bash
# Payra in simulation, on WSL (Ubuntu 24.04) or any Linux: PX4 SITL + Gazebo Harmonic with the team's Payra
# model (whichever approach ./setup/install_model.sh installed; the team uses B), the Payra bridge on PX4's
# GCS link, and the Gazebo digital twin. Then open http://localhost:8080/pilot/ (from Windows too).
#
#   bash tools/sim/run_sim_wsl.sh            start everything (stops a previous run first)
#   bash tools/sim/run_sim_wsl.sh stop       stop everything
#
# Once, before the first run (see operator/README.md, "Running it against the Gazebo simulation"):
#   - PX4 built (~/src/PX4-Autopilot, make px4_sitl) and the Payra model installed (./setup/install_model.sh full B)
#   - airframe 7001 registered in PX4 and its compass fixed: tools/sim/install_airframe.sh
#   - the winch plugin built: tools/sim/build_winch.sh
#   - python3 -m venv --system-site-packages ~/payra-twin-venv && ~/payra-twin-venv/bin/pip install websockets pymavlink pyserial
#
# Logs: ~/payra-gz.log (Gazebo), ~/payra-sim.log (PX4), ~/payra-bridge.log, ~/payra-twin.log
PX4_ROOT="${PX4_ROOT:-$HOME/src/PX4-Autopilot}"
PY="${PAYRA_PY:-$HOME/payra-twin-venv/bin/python}"
SELF="$(readlink -f "${BASH_SOURCE[0]}")"
OP="$(cd "$(dirname "$SELF")/../../operator" && pwd)"
KEY="${GCS_TOKEN:-payra-sim-key}"
WORLD="${PX4_GZ_WORLD:-baylands}"
# Where on Earth the world's origin is: GPS, the maps and the magnetic field all follow it. The drone starts
# there, on its restaurant's pad. Default: Handi & Dum, a sample restaurant in customer/js/config.js (Merul Badda,
# Dhaka), instead of Baylands Park in California. PAYRA_ORIGIN=world keeps the world's own.
ORIGIN="${PAYRA_ORIGIN:-23.774219,90.427462,10}"   # latitude, longitude, elevation (m)

stop() { pkill -f gz_twin.py; pkill -f payra_bridge.py; pkill -f "bin/px4"; pkill -f "gz sim"; sleep 2; }
stop >/dev/null 2>&1
[ "${1:-}" = "stop" ] && { echo "stopped"; exit 0; }

cd "$PX4_ROOT" || { echo "PX4 not found at $PX4_ROOT"; exit 1; }
[ -x build/px4_sitl_default/bin/px4 ] || { echo "PX4 is not built: make -C $PX4_ROOT px4_sitl"; exit 1; }
[ -f build/px4_sitl_default/etc/init.d-posix/airframes/7001_gz_payra ] || { echo "airframe 7001 missing: bash tools/sim/install_airframe.sh"; exit 1; }
git apply --reverse --check "$(dirname "$SELF")/px4-gz-magnetometer.patch" 2>/dev/null ||
  echo "WARNING: PX4's compass fix is not applied, its heading will be ~27 deg off Gazebo's: bash tools/sim/install_airframe.sh"
# The winch (the team's model asks for libFusionHexaWinch.so; ours is built by tools/sim/build_winch.sh).
export GZ_SIM_SYSTEM_PLUGIN_PATH="$HOME/.gz/sim/plugins${GZ_SIM_SYSTEM_PLUGIN_PATH:+:$GZ_SIM_SYSTEM_PLUGIN_PATH}"
[ -f "$HOME/.gz/sim/plugins/libFusionHexaWinch.so" ] ||
  echo "WARNING: no winch plugin, the box will be left on the ground: bash tools/sim/build_winch.sh"
# PX4's server config holds the sensor systems (IMU, barometer, magnetometer, GPS); without it PX4 gets no sensor data.
. build/px4_sitl_default/rootfs/gz_env.sh

# 1. Gazebo with the world, headless. Started on its own because Baylands takes longer to load than PX4 waits.
#    Run from a copy with the origin moved (same world name, so every topic stays the same); PX4's file is untouched.
WORLD_FILE="$PX4_GZ_WORLDS/$WORLD.sdf"
if [ "$ORIGIN" != "world" ]; then
  IFS=, read -r LAT LON ELE <<< "$ORIGIN"
  mkdir -p ~/payra-worlds
  sed -e "/<spherical_coordinates>/,/<\/spherical_coordinates>/{
            s|<latitude_deg>[^<]*</latitude_deg>|<latitude_deg>$LAT</latitude_deg>|
            s|<longitude_deg>[^<]*</longitude_deg>|<longitude_deg>$LON</longitude_deg>|
            s|<elevation>[^<]*</elevation>|<elevation>${ELE:-0}</elevation>|
          }" "$WORLD_FILE" > ~/payra-worlds/"$WORLD.sdf"
  WORLD_FILE=~/payra-worlds/"$WORLD.sdf"
  echo "World origin: $LAT, $LON (set PAYRA_ORIGIN=world for the world's own)"
fi
setsid nohup gz sim --verbose=2 -r -s "$WORLD_FILE" > ~/payra-gz.log 2>&1 < /dev/null &
for i in $(seq 1 120); do timeout 5 gz topic -l 2>/dev/null | grep -q "/world/$WORLD/clock" && break; sleep 2; done
echo "Gazebo: world $WORLD is running"

# 2. PX4 joins it and spawns the Payra (same pose as the package's scripts/launch_sim.sh).
PX4_GZ_STANDALONE=1 HEADLESS=1 PX4_SYS_AUTOSTART=7001 PX4_SIMULATOR=gz PX4_SIM_MODEL=gz_payra PX4_GZ_WORLD=$WORLD \
PX4_GZ_MODEL_POSE="${PX4_GZ_MODEL_POSE:-3,0,0.535,0,0,0}" setsid nohup ./build/px4_sitl_default/bin/px4 -d > ~/payra-sim.log 2>&1 < /dev/null &
for i in $(seq 1 120); do grep -aqE "Ready for takeoff|home set" ~/payra-sim.log && break; sleep 1; done
grep -aqE "Ready for takeoff|home set" ~/payra-sim.log && echo "PX4: running, home set" || echo "PX4: not ready yet, see ~/payra-sim.log"

# 3. The bridge on PX4's GCS link, and 4. the Gazebo twin.
mkdir -p ~/payra-data
GCS_TOKEN="$KEY" PYTHONUNBUFFERED=1 setsid nohup "$PY" "$OP/payra_bridge.py" udp:14550 --data ~/payra-data > ~/payra-bridge.log 2>&1 < /dev/null &
for i in $(seq 1 30); do grep -q "Drone found" ~/payra-bridge.log && break; sleep 1; done
PYTHONUNBUFFERED=1 setsid nohup "$PY" "$OP/gz_twin.py" --key "$KEY" --world "$WORLD" > ~/payra-twin.log 2>&1 < /dev/null &
sleep 6
grep -E "Drone found|VEHICLE|twin connected" ~/payra-bridge.log
grep -E "Lined up" ~/payra-twin.log
echo
echo "Pilot site: http://localhost:8080/pilot/    operator key: $KEY"
echo "Stop with:  bash \"$SELF\" stop"
