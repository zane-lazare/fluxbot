#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Postmortem state snapshot of the target: halt, then dump registers, backtrace, decoded
# fault status, and (optionally) key globals — a readable report to reason over.
# Usage: snapshot.sh
#   SNAPSHOT_GLOBALS="var1 var2 app.state"  -> also prints `print var` for each.
source "$(dirname "$0")/_common.sh"
DIR="$(dirname "$0")"

CMDS=(
  "monitor halt"
  "printf \"\n== REGISTERS ==\n\"" "info registers"
  "printf \"\n== BACKTRACE ==\n\"" "bt"
  "printf \"\n== FAULT STATUS ==\n\""
  "printf \"CFSR=%#010x HFSR=%#010x SHCSR=%#010x MMFAR=%#010x BFAR=%#010x\n\", *(unsigned int*)0xE000ED28, *(unsigned int*)0xE000ED2C, *(unsigned int*)0xE000ED24, *(unsigned int*)0xE000ED34, *(unsigned int*)0xE000ED38"
)
if [[ -n "${SNAPSHOT_GLOBALS:-}" ]]; then
  CMDS+=( "printf \"\n== GLOBALS ==\n\"" )
  for g in $SNAPSHOT_GLOBALS; do CMDS+=( "print $g" ); done
fi

OUT="$("$DIR/gdbrun.sh" --timeout 30 "${CMDS[@]}" 2>&1)"
echo "$OUT"

CFSR=$(grep -oiE "CFSR=0x[0-9a-f]+" <<<"$OUT" | head -1 | cut -d= -f2)
HFSR=$(grep -oiE "HFSR=0x[0-9a-f]+" <<<"$OUT" | head -1 | cut -d= -f2)
MMFAR=$(grep -oiE "MMFAR=0x[0-9a-f]+" <<<"$OUT" | head -1 | cut -d= -f2)
BFAR=$(grep -oiE "BFAR=0x[0-9a-f]+" <<<"$OUT" | head -1 | cut -d= -f2)
[[ -n "$CFSR" ]] && python3 "$DIR/decode_fault.py" "$CFSR" "${HFSR:-0}" "${MMFAR:-0}" "${BFAR:-0}"
