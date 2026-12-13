#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Decontaminate the target's Cortex-M debug state and clean-boot it.
#
# Why: a `debug.sh --main` (tbreak main) or `faultcatch.sh` (DEMCR vector catch) whose gdb
# session was killed by its timeout leaves an enabled FPB breakpoint / vector catch behind.
# That state lives in the debug domain and is NOT cleared by RESET_SYSTEM (nrfutil reset or
# `monitor reset`), so it fires at the next boot -> debug-event HardFault -> the target halts
# before reaching main. Symptom: the device "won't boot" / only logs the boot banner then dies.
#
# This clears FPB + DEMCR + gdb breakpoints, then resets and lets the target run free. Run it
# after any debug-build session, as part of restoring known-good firmware and releasing the probe.
#
# Requires tools/gdbserver.sh running (it owns the probe). Single owner — no other gdb client.
# Usage: clrdbg.sh
source "$(dirname "$0")/_common.sh"
DIR="$(dirname "$0")"

gdbserver_running || { echo "!! no J-Link GDB server — start tools/gdbserver.sh first"; exit 1; }

echo ">> scrubbing FPB / DEMCR / breakpoints, then reset + run"
# GDBRUN_SCRUB already injects DBG_SCRUB_EX at connect; the explicit reset+go below boots clean.
"$DIR/gdbrun.sh" --timeout 25 \
  "printf \"before: FP_CTRL=%#x FP_COMP0=%#x DEMCR=%#x\n\", *(unsigned int*)0xE0002000, *(unsigned int*)0xE0002008, *(unsigned int*)0xE000EDFC" \
  "monitor reset" \
  "monitor go" \
  2>&1 | tr -d '\r' | grep -iE 'before:|error' || true
echo ">> done — target running with a clean debug state."
