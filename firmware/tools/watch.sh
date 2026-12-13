#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Hardware data watchpoint: break the instant the CPU writes a symbol, then report the new
# value + backtrace. Answers "WHO wrote this, and from where?" without knowing the write site —
# e.g. what flips `storage` compromised, or who sets `dfu_pending`.
#
# Usage: watch.sh <symbol-or-expr> [seconds]
#   seconds = how long to wait for a write before giving up (default 30).
#
# Single owner: needs a GDB server already up. NOTE: a DWT watchpoint is set while waiting; if
# the wait times out the comparator is left armed — gdbrun.sh scrubs it at the next connect and
# `clrdbg.sh` clean-boots the target. Run it when done.
#
# IMPORTANT — HARDWARE watchpoints only. The nRF52840 DWT compares a 4-byte-aligned word. Watch
# a symbol/expr that is <=4 bytes (e.g. a uint32 / bool / pointer). If gdb can't place a hardware
# watchpoint it silently falls back to a SOFTWARE one, which single-steps the core over the
# remote J-Link link: unusably slow AND it makes gdb deaf to the timeout, wedging the probe. We
# force `set can-use-hw-watchpoints 1` and `set remote hardware-watchpoint-limit 4`, but width is
# on you — don't watch an 8-byte (int64/double) target.
source "$(dirname "$0")/_common.sh"
DIR="$(dirname "$0")"

SYM="${1:?usage: watch.sh <symbol-or-expr> [seconds]}"; SECS="${2:-30}"
gdbserver_running || { echo "!! no J-Link GDB server — start tools/gdbserver.sh first (single owner)"; exit 1; }

echo ">> watching '$SYM' for up to ${SECS}s (breaks on first write; HARDWARE watchpoint)…"
OUT="$("$DIR/gdbrun.sh" --timeout "$((SECS + 15))" \
  "monitor halt" \
  "set can-use-hw-watchpoints 1" \
  "set remote hardware-watchpoint-limit 4" \
  "printf \"before = \"" "print $SYM" \
  "watch $SYM" \
  "printf \">> armed; running…\n\"" \
  "continue" \
  "printf \"\n== WATCH HIT ==\n\"" \
  "bt" \
  "delete" \
  "monitor go" 2>&1)"
echo "$OUT"
grep -q "WATCH HIT" <<<"$OUT" \
  || echo ">> (no write to '$SYM' within ${SECS}s — watchpoint scrubbed on exit)"
