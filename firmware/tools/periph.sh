#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Per-peripheral bench reads/controls via gdb calls into the RESIDENT firmware.
# Pattern: halt -> call symbols -> go,
# one gdbrun.sh session per operation, always under a timeout.
#
# REQUIREMENTS
#   - A J-Link GDB server must be running (client op; single probe owner).
#   - BUILD_DIR must point at the build dir of the image RESIDENT on the chip
#     (default /tmp/fluxbot-build-xiao). Mismatched symbols = garbage calls.
#   - The watchdog is debugger-paused (WDT_OPT_PAUSE_HALTED_BY_DBG), so
#     halting is safe.
#
# SAFETY: if the halt lands in exception context (xPSR ISR_NUM != 0), calling
# kernel APIs (mutexes, I2C waits) from there can crash the target. The gdb
# command file detects that, resumes, and we retry — run these with the device
# sitting in IDLE for best results.
#
# Usage: periph.sh <op> [arg]
#   probe            RTC / BME280 / CO2 presence, hall + reed state
#   5v on|off        servo 5 V rail (power_5v_enable)
#   sd-power on|off  SD P-FET (power_sd_enable). OFF while mounted corrupts
#                    the mount state — only use around mount-free tests.
#   sd-verify-off    storage_verify_power_off(): 1 = FET really cuts power
#   servo-hold on|off  continuous PWM hold (servo_hold_enable)
#   servo-pos US     servo_set_position(US), US in [200,3000].
#                    Needs '5v on' + 'servo-hold on' first; instant (no sleep)
#                    when servo_move_duration_ms==0 (the default).

source "$(dirname "$0")/_common.sh"
DIR="$(dirname "$0")"

usage() { sed -n '/^# Usage:/,/^$/p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }
OP="${1:-}"; ARG="${2:-}"

onoff() {  # map on|off -> 1|0; nonzero status on anything else
  case "$1" in on) echo 1;; off) echo 0;; *) echo "!! expected on|off, got '${1:-}'" >&2; return 2;; esac
}
# NB: onoff runs in a command substitution, so callers MUST '|| exit 2' — a bare
# exit inside $() only leaves the subshell.

# Build a gdb command file that only runs PAYLOAD lines in thread context.
# gdbrun.sh's scrub already halts the core before this file is sourced.
run_guarded() {  # args: payload lines...
  local cf="$WIN_ELF_DIR/periph.gdb" out try
  gdbserver_running || { echo "!! no J-Link GDB server running — start tools/gdbserver.sh first" >&2; exit 1; }
  mkdir -p "$WIN_ELF_DIR"
  {
    echo "monitor halt"
    echo "if \$xpsr & 0x1ff"
    echo "  echo PERIPH-RETRY: halted in exception context\\n"
    echo "else"
    printf '  %s\n' "$@"
    echo "end"
    echo "monitor go"
  } > "$cf"
  for try in 1 2 3; do
    # NB: _common.sh sets -euo pipefail; a gdbrun timeout must not kill us here
    out="$("$DIR/gdbrun.sh" --timeout 30 --cmdfile "$cf" 2>&1 | tr -d '\r')" || true
    if ! grep -q 'PERIPH-RETRY' <<<"$out"; then
      if ! grep -q '^PERIPH ' <<<"$out"; then
        echo "!! no PERIPH output — gdb session failed (symbol mismatch? BUILD_DIR != resident image?):" >&2
        echo "$out" >&2
        return 1
      fi
      grep -E '^PERIPH ' <<<"$out" | sed 's/^PERIPH //'
      return 0
    fi
    sleep 0.5
  done
  echo "!! halted in exception context 3x — is the device busy? Try at IDLE." >&2
  return 1
}

case "$OP" in
  probe)
    run_guarded \
      'printf "PERIPH RTC      : present=%u time_valid=%u ts=%lld\n", (unsigned)rtc_present(), (unsigned)rtc_time_valid(), (long long)rtc_get_timestamp()' \
      'printf "PERIPH BME280   : present=%u\n", (unsigned)sensors_bme280_present()' \
      'printf "PERIPH CO2      : present=%u\n", (unsigned)sensors_co2_present()' \
      'printf "PERIPH hall     : lid_closed=%u\n", (unsigned)power_hall_sensor_closed()' \
      'printf "PERIPH reed     : active=%u\n", (unsigned)power_is_reed_active()'
    ;;
  5v)
    V="$(onoff "$ARG")" || exit 2
    run_guarded \
      "call power_5v_enable($V)" \
      "printf \"PERIPH 5v rail set: $ARG\\n\""
    ;;
  sd-power)
    V="$(onoff "$ARG")" || exit 2
    [[ "$V" == 0 ]] && echo ">> NOTE: cutting SD power under a live mount corrupts mount state" >&2
    run_guarded \
      "call power_sd_enable($V)" \
      "printf \"PERIPH sd power set: $ARG\\n\""
    ;;
  sd-verify-off)
    run_guarded \
      'printf "PERIPH sd_power_off_ok=%u (1 = P-FET cuts power)\n", (unsigned)storage_verify_power_off()'
    ;;
  servo-hold)
    V="$(onoff "$ARG")" || exit 2
    run_guarded \
      "printf \"PERIPH servo_hold_enable($V) rc=%d\\n\", (int)servo_hold_enable($V)"
    ;;
  servo-pos)
    [[ "$ARG" =~ ^[0-9]+$ ]] && (( 10#$ARG >= 200 && 10#$ARG <= 3000 )) \
      || { echo "!! servo-pos needs a pulse width in [200,3000] us" >&2; exit 2; }
    ARG=$((10#$ARG))
    run_guarded \
      "printf \"PERIPH servo_set_position($ARG) rc=%d (-13 = hold not enabled)\\n\", (int)servo_set_position($ARG)"
    ;;
  *) usage ;;
esac
