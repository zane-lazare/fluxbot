#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# RTT viewer, single-owner aware.
#   - If a GDB server is running, read RTT over its telnet port (the server owns the probe).
#   - If the probe is idle, open JLinkRTTLogger standalone to a logfile and tail it.
source "$(dirname "$0")/_common.sh"

if gdbserver_running; then
  HOST="localhost"
  timeout 1 bash -c ">/dev/tcp/localhost/$RTT_PORT" 2>/dev/null || HOST="$(win_host)"
  echo ">> GDB server up — reading RTT via telnet $HOST:$RTT_PORT"
  if command -v nc >/dev/null;     then exec nc "$HOST" "$RTT_PORT"
  elif command -v telnet >/dev/null; then exec telnet "$HOST" "$RTT_PORT"
  else echo "!! need nc or telnet (apt install netcat-openbsd)"; exit 1; fi
fi

# Idle probe: standalone logger.
[[ -e "$JLINK_RTTLOGGER" ]] || { echo "!! not found: $JLINK_RTTLOGGER (install SEGGER J-Link Software)"; exit 1; }
LOG_WIN='C:\Temp\fluxbot-rtt.log'
LOG_WSL="$(wslpath -u "$LOG_WIN")"
echo ">> standalone RTT logger -> $LOG_WIN (Ctrl-C to stop)"
"$JLINK_RTTLOGGER" -Device "$DEVICE" -If SWD -Speed "$SWD_SPEED" -RTTChannel 0 "$LOG_WIN" &
LPID=$!
trap 'kill $LPID 2>/dev/null' EXIT
sleep 1
tail -f "$LOG_WSL"
