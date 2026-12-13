#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Arm Cortex-M fault vector catch, let the target run, and dump a decoded snapshot the
# instant a fault fires. For reproducing crashes/hardfaults autonomously.
# Usage: faultcatch.sh [wait_seconds]   (default 120; if no fault fires it times out cleanly)
#
# DEMCR (0xE000EDFC) fault-catch bits set:
#   VC_HARDERR 0x400 | VC_BUSERR 0x100 | VC_STATERR 0x80 | VC_CHKERR 0x40
#   | VC_NOCPERR 0x20 | VC_MMERR 0x10   = 0x5F0
source "$(dirname "$0")/_common.sh"
DIR="$(dirname "$0")"
WAIT="${1:-120}"
OUTF=/tmp/faultcatch.out

"$DIR/gdbrun.sh" --timeout "$WAIT" \
  "set {unsigned int}0xE000EDFC = {unsigned int}0xE000EDFC | 0x5F0" \
  "printf \"fault catch armed (DEMCR=%#x); running up to ${WAIT}s...\n\", *(unsigned int*)0xE000EDFC" \
  "continue" \
  "printf \"\n*** TARGET HALTED  PC=%#x  LR=%#x ***\n\", \$pc, \$lr" \
  "info registers" "bt" \
  "printf \"CFSR=%#010x HFSR=%#010x MMFAR=%#010x BFAR=%#010x\n\", *(unsigned int*)0xE000ED28, *(unsigned int*)0xE000ED2C, *(unsigned int*)0xE000ED34, *(unsigned int*)0xE000ED38" \
  2>&1 | tee "$OUTF"

if grep -q "TARGET HALTED" "$OUTF"; then
  CFSR=$(grep -oiE "CFSR=0x[0-9a-f]+" "$OUTF" | head -1 | cut -d= -f2)
  HFSR=$(grep -oiE "HFSR=0x[0-9a-f]+" "$OUTF" | head -1 | cut -d= -f2)
  MMFAR=$(grep -oiE "MMFAR=0x[0-9a-f]+" "$OUTF" | head -1 | cut -d= -f2)
  BFAR=$(grep -oiE "BFAR=0x[0-9a-f]+" "$OUTF" | head -1 | cut -d= -f2)
  python3 "$DIR/decode_fault.py" "$CFSR" "${HFSR:-0}" "${MMFAR:-0}" "${BFAR:-0}"
else
  echo ">> no fault within ${WAIT}s (target still running). Re-run with a longer window or reproduce the trigger."
fi
