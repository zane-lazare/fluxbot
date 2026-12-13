#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Thin wrapper for raw sigrok-cli.exe captures from WSL.
# Resolves the exe, converts a save path to Windows form, strips CRLF from output.
#
# Usage:
#   tools/logic/capture.sh --scan
#   tools/logic/capture.sh -d <driver> -C D4,D5 --time 2000ms -o out.sr -O srzip
#
# Any -o <path> argument is converted with `wslpath -w` so the .exe writes to a
# valid Windows path. All other args are passed through unchanged.
set -euo pipefail

EXE="${FLUXLOGIC_SIGROK:-sigrok-cli.exe}"   # set FLUXLOGIC_SIGROK to your build (setup.md)

args=()
while [[ $# -gt 0 ]]; do
  if [[ "$1" == "-o" && $# -ge 2 ]]; then
    args+=("-o" "$(wslpath -w "$2" 2>/dev/null || echo "$2")")
    shift 2
  else
    args+=("$1")
    shift
  fi
done

"$EXE" "${args[@]}" | tr -d '\r'
