#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Shared config + helpers for the J-Link-over-WSL scripts.
# Requires SEGGER J-Link Software (the JLinkARM DLL + GDB server + RTT logger) and nrfutil
# with the `device` plugin installed on Windows, and a wired J-Link probe.
set -euo pipefail

# --- Windows tool paths (override by exporting before running) ---
# NRFUTIL, GDB and WIN_GDB default to the first nRF Connect toolchain found under
# /mnt/c/ncs/toolchains (Windows) and $HOME/ncs/toolchains (WSL); export them if yours differ.
: "${NRFUTIL:=$(ls -d /mnt/c/ncs/toolchains/*/nrfutil/bin/nrfutil.exe 2>/dev/null | head -1)}"
# SEGGER installs to a version-suffixed dir (e.g. JLink_V952). Auto-pick the newest.
: "${JLINK_DIR:=$(ls -d "/mnt/c/Program Files/SEGGER/"JLink* 2>/dev/null | sort -V | tail -1)}"
: "${JLINK_GDBSERVER:=$JLINK_DIR/JLinkGDBServerCL.exe}"
: "${JLINK_RTTLOGGER:=$JLINK_DIR/JLinkRTTLogger.exe}"

# --- Project params ---
: "${DEVICE:=nRF52840_xxAA}"                 # SEGGER device name (J-Link GDB server / RTT)
: "${BOARD:=xiao_ble/nrf52840}"
: "${BUILD_DIR:=/tmp/fluxbot-build-xiao}"
: "${HEX:=$BUILD_DIR/zephyr/zephyr.hex}"
: "${ELF:=$BUILD_DIR/zephyr/zephyr.elf}"
: "${GDB:=$(ls -d "$HOME"/ncs/toolchains/*/opt/zephyr-sdk/arm-zephyr-eabi/bin/arm-zephyr-eabi-gdb 2>/dev/null | head -1)}"
# Windows ARM gdb (nRF Connect toolchain). debug.sh drives THIS over interop so it reaches
# the GDB server on Windows localhost — the WSL2-NAT->host-IP path is blocked on Win10.
: "${WIN_GDB:=$(ls -d /mnt/c/ncs/toolchains/*/opt/zephyr-sdk/arm-zephyr-eabi/bin/arm-zephyr-eabi-gdb.exe 2>/dev/null | head -1)}"
# This file lives in firmware/tools/, so both paths follow from its own location.
: "${FIRMWARE_DIR:=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
: "${REPO_ROOT:=$(dirname "$FIRMWARE_DIR")}"
: "${GDB_PORT:=2331}"
: "${RTT_PORT:=19021}"
: "${SWD_SPEED:=1000}"

# gdb commands that scrub leftover Cortex-M debug state. A `debug.sh --main` (tbreak) or
# `faultcatch.sh` (DEMCR vector catch) killed by its timeout leaves an enabled FPB comparator
# and/or DEMCR vector-catch bits behind. That state lives in the debug domain and survives
# RESET_SYSTEM, so it fires at the NEXT boot -> debug-event HardFault -> the target never reaches
# main. Splicing this in after connecting clears it so the target boots. Halts the core.
#   FP_CTRL  0xE0002000 = 2          -> KEY=1, ENABLE=0  (disable the whole FPB unit)
#   FP_COMP0 0xE0002008 = 0          -> drop the stale breakpoint address (belt-and-suspenders)
#   DEMCR    0xE000EDFC = 0x01000000 -> keep TRCENA, clear every VC_* vector catch
#   DWT FUNCTIONn 0xE000102{8,...} = 0 -> disable any stale DWT data watchpoint. A killed
#     `watch` session leaves the comparator armed; like FPB it survives RESET_SYSTEM and would
#     re-halt the next run/boot. gdb's `delete` only removes watchpoints IT still tracks, so a
#     comparator from a previous (dead) session needs an explicit FUNCTION=0. nRF52840 DWT has
#     4 comparators; FUNCTION regs are at 0xE0001028 + 0x10*n.
DBG_SCRUB_EX=(
  -ex "monitor halt"
  -ex "delete"
  -ex "set {unsigned int}0xE0002008 = 0"
  -ex "set {unsigned int}0xE0002000 = 2"
  -ex "set {unsigned int}0xE000EDFC = 0x01000000"
  -ex "set {unsigned int}0xE0001028 = 0"
  -ex "set {unsigned int}0xE0001038 = 0"
  -ex "set {unsigned int}0xE0001048 = 0"
  -ex "set {unsigned int}0xE0001058 = 0"
)

# SEGGER RTT control-block symbol — read logs straight out of RAM via gdb. The J-Link RTT
# auto-search can't find it: the custom .rtt_buff_data section puts the 4KB up-buffer at RAM
# base and pushes _SEGGER_RTT past the default ~4KB search window (it lands at 0x20001010).
: "${RTT_CB_SYM:=_SEGGER_RTT}"

win_host() { ip route show default | awk '{print $3}'; }

# Copy the ELF to a Windows-local path and echo its Windows path. Avoids the intermittent
# `BFD: ... file truncated` failures when the Windows gdb reads it over \\wsl.localhost.
: "${WIN_ELF_DIR:=/mnt/c/Temp/fluxbot}"
local_elf_win() {
  mkdir -p "$WIN_ELF_DIR"
  cp -f "$ELF" "$WIN_ELF_DIR/$(basename "$ELF")"
  wslpath -w "$WIN_ELF_DIR/$(basename "$ELF")"
}

# Echo the GDB target host:port — localhost if it's listening, else the Windows host IP.
gdb_target() {
  if timeout 1 bash -c ">/dev/tcp/localhost/$GDB_PORT" 2>/dev/null; then
    echo "localhost:$GDB_PORT"
  else
    echo "$(win_host):$GDB_PORT"
  fi
}

# Is a Windows-side J-Link GDB server already running? (single-owner check)
# Buffer tasklist output before grepping: under `set -o pipefail`, `grep -q` closes
# the pipe on first match and SIGPIPEs the slow tasklist.exe (rc 141), which pipefail
# would then report as "no server" precisely when a server IS present. Fully consuming
# tasklist into a var first avoids that race.
gdbserver_running() {
  local out
  out=$(tasklist.exe 2>/dev/null | tr -d '\r')
  grep -qi 'JLinkGDBServer' <<<"$out"
}

# Resolve the single connected probe's serial number (empty unless exactly one J-Link).
# Verified against nrfutil device 2.19.2 JSON: serialNumber is the 12-digit
# form (e.g. 000123456789). Override by exporting SNR=... .
probe_snr() {
  command -v jq >/dev/null || { echo "probe_snr: jq required (apt install jq)" >&2; return 1; }
  local snrs
  # Filter to actual J-Link probes (traits.jlink). Without this, a co-present
  # USB-CDC device (e.g. the board's own USB serial when USB-powered) counts as
  # a second "device" and breaks the exactly-one check.
  snrs=$("$NRFUTIL" device list --json 2>/dev/null | tr -d '\r' \
    | jq -r 'select(.type=="info") | .data.devices[] | select(.traits.jlink==true) | .serialNumber' 2>/dev/null)
  [[ $(grep -c . <<<"$snrs") -eq 1 ]] && printf '%s\n' "$snrs"
}
