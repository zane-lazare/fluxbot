#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Headless gdb recipe runner against the J-Link server — the foundation other debug tools
# (and autonomous debug recipes) build on. Connects over Windows localhost (via the Windows
# gdb + interop), runs the given commands in batch, always under a timeout, then exits.
#
# Usage:
#   gdbrun.sh [--timeout N] [--no-connect] CMD [CMD ...]   # each CMD is a gdb command
#   gdbrun.sh [--timeout N] --cmdfile FILE.gdb             # source a gdb command file
# Examples:
#   gdbrun.sh "monitor halt" "info registers pc sp" "bt"
#   GDBRUN_TIMEOUT=60 gdbrun.sh "continue"
#
# Boilerplate handled: local ELF copy (no UNC truncation), substitute-path, target connect,
# pagination off, hard timeout (never hangs the caller).
source "$(dirname "$0")/_common.sh"

TO="${GDBRUN_TIMEOUT:-40}"
CONNECT=1
EX=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --timeout)    TO="$2"; shift 2 ;;
    --no-connect) CONNECT=0; shift ;;
    --cmdfile)    EX+=( -x "$(wslpath -w "$2")" ); shift 2 ;;
    *)            EX+=( -ex "$1" ); shift ;;
  esac
done

[[ -f "$ELF" ]] || { echo "!! missing $ELF (build first)"; exit 1; }
[[ -e "$WIN_GDB" ]] || { echo "!! missing $WIN_GDB (set WIN_GDB=...)"; exit 1; }
gdbserver_running || echo "!! warning: no J-Link GDB server detected — start tools/gdbserver.sh first" >&2

ELF_WIN="$(local_elf_win)"
REPO_WIN="$(wslpath -m "$REPO_ROOT")"
PRE=( -ex "set pagination off" -ex "set substitute-path $REPO_ROOT $REPO_WIN" )
if [[ "$CONNECT" == 1 ]]; then
  PRE+=( -ex "target remote localhost:$GDB_PORT" )
  # Scrub stale FPB breakpoints / DEMCR vector catches left by a timeout-killed debug session
  # so they can't fault the target's next boot. Opt out with GDBRUN_SCRUB=0 (faultcatch/debug
  # set their own debug state AFTER this in their -ex args, so the scrub doesn't fight them).
  [[ "${GDBRUN_SCRUB:-1}" == 1 ]] && PRE+=( "${DBG_SCRUB_EX[@]}" )
fi

exec timeout "$TO" "$WIN_GDB" "$ELF_WIN" -batch "${PRE[@]}" "${EX[@]}"
