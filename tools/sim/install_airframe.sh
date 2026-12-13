#!/usr/bin/env bash
# Prepare the user's PX4 tree for the Payra simulation, then rebuild PX4 SITL:
#  1. register the Payra hexacopter as PX4 airframe 7001 (model gz_payra), which the Payra package's
#     scripts/launch_sim.sh asks for but does not install;
#  2. fix the simulated compass (px4-gz-magnetometer.patch). Gazebo Harmonic's magnetometer system works out Earth's
#     field north/east/down but rotates it as if it were east/north/up, and PX4 v1.17's bridge only swaps the axes
#     back, so the declination arrives mirrored and PX4's heading is about 27 deg off Gazebo's truth at Baylands
#     (any model, the stock x500 too). The patch has Gazebo use east/north/up and converts it properly.
#     Undo with: git -C ~/src/PX4-Autopilot apply -R <this folder>/px4-gz-magnetometer.patch
#   bash tools/sim/install_airframe.sh            (PX4_ROOT defaults to ~/src/PX4-Autopilot)
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PX4_ROOT="${PX4_ROOT:-$HOME/src/PX4-Autopilot}"
A="$PX4_ROOT/ROMFS/px4fmu_common/init.d-posix/airframes"
cp "$HERE/7001_gz_payra" "$A/7001_gz_payra"
grep -q "7001_gz_payra" "$A/CMakeLists.txt" || sed -i 's/^\t4001_gz_x500$/\t4001_gz_x500\n\t7001_gz_payra/' "$A/CMakeLists.txt"
grep -q "7001_gz_payra" "$A/CMakeLists.txt" || { echo "could not add 7001_gz_payra to $A/CMakeLists.txt; add it by hand"; exit 1; }

P="$HERE/px4-gz-magnetometer.patch"
if git -C "$PX4_ROOT" apply --reverse --check "$P" 2>/dev/null; then
  echo "compass fix already applied"
elif git -C "$PX4_ROOT" apply --check "$P" 2>/dev/null; then
  git -C "$PX4_ROOT" apply "$P" && echo "compass fix applied"
else
  echo "compass fix does not apply to this PX4 version (made for v1.17.0); see $P"; exit 1
fi

make -C "$PX4_ROOT" px4_sitl
echo "airframe 7001_gz_payra installed"
