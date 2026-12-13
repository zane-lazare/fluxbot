#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Interactive GDB session from the WSL shell — drives the WINDOWS arm gdb (via interop)
# so it reaches the J-Link GDB server on Windows localhost:2331. Avoids the WSL2-NAT->host
# wall (Win10 has no mirrored mode). Requires gdbserver.sh running. One GDB client at a time.
#
# Usage: debug.sh [--main]
#   (default)  attach + halt the running target at its current PC
#   --main     reset and run to main() via Cortex-M vector catch (DEMCR.VC_CORERESET),
#              then drop to the prompt halted at main — for debugging the boot/init path
#
# The ELF is copied to a Windows-local path first (UNC reads over \\wsl.localhost are flaky).
source "$(dirname "$0")/_common.sh"

[[ -f "$ELF" ]] || { echo "!! missing $ELF (build first)"; exit 1; }
[[ -e "$WIN_GDB" ]] || { echo "!! missing $WIN_GDB (set WIN_GDB=...)"; exit 1; }
gdbserver_running || echo "!! warning: no J-Link GDB server detected — start tools/gdbserver.sh first"

ELF_WIN="$(local_elf_win)"
REPO_WIN="$(wslpath -m "$REPO_ROOT")"   # forward-slash Windows path for substitute-path
COMMON=( -ex "set substitute-path $REPO_ROOT $REPO_WIN"
         -ex "target remote localhost:$GDB_PORT" )
# Scrub any stale FPB breakpoint / DEMCR vector catch a prior killed session left behind, so it
# can't fault this boot. The --main path then re-sets DEMCR.VC_CORERESET cleanly on top of it.
[[ "${GDBRUN_SCRUB:-1}" == 1 ]] && COMMON+=( "${DBG_SCRUB_EX[@]}" )

if [[ "${1:-}" == "--main" ]]; then
  echo ">> windows gdb -> localhost:$GDB_PORT  (reset-to-main via vector catch)  elf=$ELF_WIN"
  exec "$WIN_GDB" "$ELF_WIN" "${COMMON[@]}" \
    -ex "monitor halt" \
    -ex "set {unsigned int}0xE000EDFC = {unsigned int}0xE000EDFC | 1" \
    -ex "monitor reset" \
    -ex "tbreak main" \
    -ex "continue"
else
  echo ">> windows gdb -> localhost:$GDB_PORT  (attach + halt)  elf=$ELF_WIN"
  exec "$WIN_GDB" "$ELF_WIN" "${COMMON[@]}" -ex "monitor halt"
fi
