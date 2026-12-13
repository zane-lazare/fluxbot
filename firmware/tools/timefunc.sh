#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Measure how long a function takes, in CPU cycles, using the Cortex-M DWT cycle counter.
# Breaks at entry, zeroes CYCCNT, runs to return (`finish`), reads the delta → microseconds.
#
# Usage: timefunc.sh <symbol> [seconds]
#   seconds = how long to wait for the function to actually run (default 60).
#
# CAVEAT: CYCCNT counts core clock cycles (64 MHz). Cycles where the core is halted by the
# debugger don't count, but time the function spends in k_sleep()/WFI (core asleep, not halted)
# is NOT counted either — so this is CPU-active time, not wall-clock. Ideal for compute-bound
# sections (CRC, serialization, math); misleading for anything that sleeps. Needs a server up.
source "$(dirname "$0")/_common.sh"
DIR="$(dirname "$0")"

SYM="${1:?usage: timefunc.sh <symbol> [seconds]}"; SECS="${2:-60}"
gdbserver_running || { echo "!! no J-Link GDB server — start tools/gdbserver.sh first"; exit 1; }

echo ">> timing '$SYM' (waits up to ${SECS}s for it to run; CPU-active cycles)…"
# NB: keep gdb's printf integer-only — float (%f) formatting over the remote target tries to
# malloc() on-device and fails. Emit raw CYCCNT, do the us conversion on the host below.
OUT="$("$DIR/gdbrun.sh" --timeout "$((SECS + 20))" \
  "monitor halt" \
  "set *(unsigned int*)0xE000EDFC = *(unsigned int*)0xE000EDFC | 0x01000000" \
  "set *(unsigned int*)0xE0001000 = *(unsigned int*)0xE0001000 | 1" \
  "tbreak $SYM" \
  "continue" \
  "set *(unsigned int*)0xE0001004 = 0" \
  "finish" \
  "printf \"\nCYCCNT=%u\n\", *(unsigned int*)0xE0001004" \
  "delete" \
  "monitor go" 2>&1)"
echo "$OUT"
CYC="$(grep -oE 'CYCCNT=[0-9]+' <<<"$OUT" | head -1 | cut -d= -f2)"
if [[ -n "$CYC" ]]; then
  awk -v c="$CYC" 'BEGIN{ printf ">> %s ran %d core-cycles = %.2f us (CPU-active, @64MHz)\n", "'"$SYM"'", c, c/64.0 }'
else
  echo ">> '$SYM' did not run within ${SECS}s (no measurement) — widen the window or trigger it."
fi
