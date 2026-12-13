#!/usr/bin/env bash
# Build the Payra winch plugin (tools/sim/winch: libFusionHexaWinch.so, fusion_hexa::TensionWinch) and put it
# where Gazebo looks for system plugins (~/.gz/sim/plugins). The team's model.full.sdf already asks for it.
# Needs Gazebo Harmonic's development files (libgz-sim8-dev) and cmake.
#   bash tools/sim/build_winch.sh
set -euo pipefail
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/winch" && pwd)"
BUILD="${PAYRA_WINCH_BUILD:-$HOME/payra-winch-build}"
DEST="$HOME/.gz/sim/plugins"
cmake -S "$SRC" -B "$BUILD" -DCMAKE_BUILD_TYPE=Release > /dev/null
cmake --build "$BUILD" -j"$(nproc)"
mkdir -p "$DEST"
cp "$BUILD/libFusionHexaWinch.so" "$DEST/"
echo "installed $DEST/libFusionHexaWinch.so (restart Gazebo to load it)"
