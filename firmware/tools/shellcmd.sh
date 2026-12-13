#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Send ONE command line to the Zephyr shell on SEGGER RTT channel 1 and print
# the response — entirely through the J-Link GDB server (no JLinkRTTClient:
# the control block at ~0x20001010 sits past the RTT engine's auto-search
# window, and WSL can't reach a Windows-side telnet port anyway).
#
# Host side of the RTT ring protocol, via gdb memory access:
#   down aDown[1] (host->target): write bytes at WrOff, advance WrOff
#   up   aUp[1]   (target->host): read [RdOff, WrOff), advance RdOff
#
# REQUIREMENTS
#   - bench-shell image RESIDENT (firmware/debug-shell.conf build) and
#     BUILD_DIR pointing at its build dir (for matching symbols)
#   - a running GDB server (client op; single probe owner)
#
# Usage: shellcmd.sh [--wait SECS] "flux probe"
#   --wait   settle time before reading the response (default 2; use more for
#            slow ops like 'flux sd test' — the mount alone sleeps 500 ms)
source "$(dirname "$0")/_common.sh"
DIR="$(dirname "$0")"

WAIT=2
if [[ "${1:-}" == --wait ]]; then
  [[ $# -ge 2 && "$2" =~ ^[0-9]+$ ]] || { echo "!! --wait needs an integer seconds value" >&2; exit 2; }
  WAIT="$2"; shift 2
fi
CMD="${1:?usage: shellcmd.sh [--wait SECS] \"shell command\"}"
CH=1   # must match CONFIG_SHELL_BACKEND_RTT_BUFFER in firmware/debug-shell.conf

gdbserver_running || { echo "!! no J-Link GDB server running — start tools/gdbserver.sh first" >&2; exit 1; }

# --- pass 1: down-buffer geometry ------------------------------------------
# NB: _common.sh sets -euo pipefail; '|| true' keeps a no-match grep or a gdb
# failure from silently killing the script before the diagnostic below.
GEO="$("$DIR/gdbrun.sh" --timeout 20 \
  "monitor halt" \
  "printf \"GEO %u %u %u\n\", (unsigned)_SEGGER_RTT.aDown[$CH].SizeOfBuffer, (unsigned)_SEGGER_RTT.aDown[$CH].WrOff, (unsigned)_SEGGER_RTT.aDown[$CH].RdOff" \
  "monitor go" 2>&1 | tr -d '\r' | grep -m1 '^GEO ')" || true
read -r _ SIZE WR RD <<<"$GEO" || true
[[ -n "${SIZE:-}" && -n "${WR:-}" && -n "${RD:-}" && "$SIZE" -gt 0 ]] \
  || { echo "!! no shell down-buffer on RTT channel $CH — is the bench-shell image resident (and BUILD_DIR its build dir)?" >&2; exit 1; }

LINE="$CMD"$'\n'
LEN=${#LINE}
FREE=$(( (RD - WR - 1 + SIZE) % SIZE ))
(( LEN <= FREE )) || { echo "!! command too long for the down-buffer ($LEN > $FREE free)" >&2; exit 1; }

# --- pass 2: write the line byte-by-byte (ring-safe) + publish WrOff --------
EX=( "monitor halt" )
i=0
while (( i < LEN )); do
  ch="${LINE:$i:1}"
  printf -v byte '%d' "'$ch"
  EX+=( "set {unsigned char}((unsigned char*)_SEGGER_RTT.aDown[$CH].pBuffer + $(( (WR + i) % SIZE ))) = $byte" )
  i=$(( i + 1 ))
done
EX+=( "set _SEGGER_RTT.aDown[$CH].WrOff = $(( (WR + LEN) % SIZE ))" "monitor go" )
"$DIR/gdbrun.sh" --timeout 30 "${EX[@]}" >/dev/null 2>&1 || { echo "!! gdb write pass failed" >&2; exit 1; }

# --- let the shell thread consume + execute ---------------------------------
sleep "$WAIT"

# --- pass 3: read the up-buffer [RdOff, WrOff), advance RdOff ----------------
DUMP_WIN='C:/Temp/fluxbot/shellrsp.bin'
DUMP_WSL="$(wslpath -u "$DUMP_WIN")"
mkdir -p "$(dirname "$DUMP_WSL")" "$WIN_ELF_DIR"; : > "$DUMP_WSL"
CF="$WIN_ELF_DIR/shellcmd.gdb"
{
  echo "monitor halt"
  echo "set \$sz = (unsigned)_SEGGER_RTT.aUp[$CH].SizeOfBuffer"
  echo "set \$rd = (unsigned)_SEGGER_RTT.aUp[$CH].RdOff"
  echo "set \$wr = (unsigned)_SEGGER_RTT.aUp[$CH].WrOff"
  echo "set \$pb = (char*)_SEGGER_RTT.aUp[$CH].pBuffer"
  # dump args must be single tokens: this gdb's dump parser rejects
  # space-containing parenthesized exprs with convenience vars
  echo "if \$wr > \$rd"
  echo "  set \$dstart = \$pb + \$rd"
  echo "  set \$dend = \$pb + \$wr"
  echo "  dump binary memory $DUMP_WIN \$dstart \$dend"
  echo "end"
  echo "if \$wr < \$rd"
  echo "  set \$dstart = \$pb + \$rd"
  echo "  set \$dend = \$pb + \$sz"
  echo "  set \$aend = \$pb + \$wr"
  echo "  dump binary memory $DUMP_WIN \$dstart \$dend"
  echo "  append binary memory $DUMP_WIN \$pb \$aend"
  echo "end"
  echo "set _SEGGER_RTT.aUp[$CH].RdOff = \$wr"
  echo "monitor go"
} > "$CF"
if ! RSPOUT="$("$DIR/gdbrun.sh" --timeout 20 --cmdfile "$CF" 2>&1)"; then
  echo "!! gdb read pass failed (target may be left halted — check with snapshot):" >&2
  echo "$RSPOUT" >&2
  exit 1
fi

# --- print: strip NULs, ANSI color/cursor codes, and the shell prompt --------
if [[ -s "$DUMP_WSL" ]]; then
  tr -d '\000\r' < "$DUMP_WSL" \
    | sed -E 's/\x1b\[[0-9;]*[A-Za-z]//g' \
    | sed -E 's/^[a-z]+:~\$ ?//g'
else
  echo "(no response in the up-buffer — wrong channel, image not resident, or command still running: retry with --wait $((WAIT * 3)))"
fi
