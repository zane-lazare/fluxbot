#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Launches the Windows J-Link GDB server. Long-running: holds the probe until killed.
# Run flash.sh BEFORE this (single-owner rule), not while it's up.
source "$(dirname "$0")/_common.sh"

[[ -e "$JLINK_GDBSERVER" ]] || {
  echo "!! not found: $JLINK_GDBSERVER  (install SEGGER J-Link Software or set JLINK_DIR)"; exit 1; }

echo ">> J-Link GDB server: $DEVICE / SWD / ${SWD_SPEED}kHz / port $GDB_PORT (Ctrl-C to release probe)"
# -nogui keeps it headless. Do not auto-accept probe firmware updates.
# Default localhost-only binding is correct: both clients (native-Windows VS Code and
# debug.sh's Windows gdb over interop) connect via Windows localhost. No firewall rule needed.
"$JLINK_GDBSERVER" -Device "$DEVICE" -If SWD -Speed "$SWD_SPEED" -port "$GDB_PORT" -nogui
