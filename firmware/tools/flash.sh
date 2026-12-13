#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Usage: tools/flash.sh [--build]
#   --build   run `west build` into $BUILD_DIR first
#
# Sector-erase (ERASE_RANGES_TOUCHED_BY_FIRMWARE) — preserves the UF2 bootloader.
# NEVER chip-erase here: nrfutil's default is ERASE_ALL, which would brick the boot path
# (the image starts at 0x27000; nothing in zephyr.hex sits at the 0x0 reset vector).
source "$(dirname "$0")/_common.sh"

if [[ "${1:-}" == "--build" ]]; then
  echo ">> west build ($BOARD) -> $BUILD_DIR"
  ( cd "$FIRMWARE_DIR" && west build -b "$BOARD" -d "$BUILD_DIR" --no-sysbuild )
fi

[[ -f "$HEX" ]] || { echo "!! missing $HEX (build first with --build)"; exit 1; }
if gdbserver_running; then
  echo "!! a J-Link GDB server is running — it owns the probe. Stop it before flashing."; exit 1
fi

SNR="${SNR:-$(probe_snr)}"
[[ -n "$SNR" ]] || { echo "!! need exactly one J-Link; set SNR=... and re-run"; "$NRFUTIL" device list; exit 1; }

WIN_HEX="$(wslpath -w "$HEX")"
echo ">> programming $WIN_HEX  (snr=$SNR, sector-erase, verify, reset)"
# Syntax confirmed against nrfutil device 2.19.2: erase/verify/reset are --options sub-keys.
"$NRFUTIL" device program \
  --firmware "$WIN_HEX" \
  --core application \
  --options chip_erase_mode=ERASE_RANGES_TOUCHED_BY_FIRMWARE,verify=VERIFY_READ,reset=RESET_SYSTEM \
  --serial-number "$SNR"
echo ">> done."
