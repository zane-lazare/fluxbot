#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Capture Zephyr deferred-log output over RTT — needs an RTT-enabled build (firmware/debug-rtt.conf).
#
# How: read the SEGGER RTT up-buffer straight out of target RAM through the GDB server, instead
# of using JLinkRTTClient/the J-Link RTT engine. This firmware places the RTT control block in a
# custom section (.rtt_buff_data), which puts the 4 KB up-buffer at RAM base and pushes
# _SEGGER_RTT to ~0x20001010 — just past the J-Link's default ~4 KB RTT auto-search window, so
# the RTT engine never attaches. Reading `_SEGGER_RTT.aUp[0]` symbolically always works.
#
# Usage: rttlog.sh [--reset] [seconds]
#   --reset    scrub debug state + reset the target first, to capture the boot banner from t=0
#   seconds    settle/capture time before the buffer is read (default 6)
#
# Single owner: refuses if a GDB server is already running. Starts its own, captures, stops it.
# Note: OVERWRITE-mode ring buffer (4 KB). A clean boot to IDLE logs well under 4 KB, so the
# banner survives; if you capture a long-running target the oldest lines may have been overwritten.
source "$(dirname "$0")/_common.sh"
DIR="$(dirname "$0")"

RESET=0; SECS=6
for a in "$@"; do case "$a" in --reset) RESET=1;; [0-9]*) SECS="$a";; esac; done

[[ -f "$ELF" ]] || { echo "!! missing $ELF (build the RTT image first: -DEXTRA_CONF_FILE=debug-rtt.conf)"; exit 1; }
gdbserver_running && { echo "!! a GDB server is already running — stop it first (single owner)"; exit 1; }

SRV=""
stop() {
  taskkill.exe /IM JLinkGDBServerCL.exe /F >/dev/null 2>&1 || true
  [[ -n "$SRV" ]] && kill "$SRV" 2>/dev/null || true
}
trap stop EXIT   # clean up even if a step fails under `set -e`

echo ">> starting GDB server (owns the probe)…"
"$JLINK_GDBSERVER" -Device "$DEVICE" -If SWD -Speed "$SWD_SPEED" -port "$GDB_PORT" -nogui >/tmp/rttlog-gdbsrv.log 2>&1 &
SRV=$!; sleep 3

if [[ "$RESET" == 1 ]]; then
  echo ">> scrub + reset to capture from boot (gdbrun scrubs stale FPB/DEMCR at connect)"
  "$DIR/gdbrun.sh" --timeout 20 "monitor reset" "monitor go" >/dev/null 2>&1 || true
fi
echo ">> letting the target run ${SECS}s…"; sleep "$SECS"

DUMP_WIN='C:\Temp\fluxbot\rtt.bin'; DUMP_WSL="$(wslpath -u "$DUMP_WIN")"
mkdir -p "$(dirname "$DUMP_WSL")"; : > "$DUMP_WSL"
# Dump [pBuffer, pBuffer+WrOff) — addresses come from the live control block, no hardcoding.
WR="$("$DIR/gdbrun.sh" --timeout 20 \
  "monitor halt" \
  "printf \"WrOff=%u\n\", $RTT_CB_SYM.aUp[0].WrOff" \
  "dump binary memory ${DUMP_WIN//\\/\/} (char*)$RTT_CB_SYM.aUp[0].pBuffer ((char*)$RTT_CB_SYM.aUp[0].pBuffer + $RTT_CB_SYM.aUp[0].WrOff)" \
  "monitor go" \
  2>&1 | tr -d '\r' | grep -oE 'WrOff=[0-9]+' | head -1 | cut -d= -f2)"

stop; trap - EXIT
echo "==== RTT log (WrOff=${WR:-0} bytes, via gdb RAM read) ===="
if [[ "${WR:-0}" -gt 0 && -s "$DUMP_WSL" ]]; then
  # strip NULs and ANSI SGR color codes for a clean terminal dump
  tr -d '\000' < "$DUMP_WSL" | sed -E 's/\x1b\[[0-9;]*m//g'
else
  echo "(nothing in the up-buffer — is this an RTT build? did the target reach main? try --reset)"
fi
