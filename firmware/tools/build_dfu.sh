#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Build the DFU variant of the firmware: MCUboot chain-loaded by the UF2
# bootloader, plus the application with MCUmgr SMP over BLE, signed and
# packaged by tools/dfu_package.py. The default build (prj.conf alone,
# `west build ... --no-sysbuild`) is untouched by this script.
#
# Usage: tools/build_dfu.sh [--dev-key | --build-only PUBKEY] [--no-lto] [--margin BYTES]
#   --dev-key       sign with the published NCS development key (bench only);
#                   outputs are named *-devkey-* so they cannot pass for a release
#   --build-only PUBKEY
#                   build MCUboot (for this public key) and the application, and
#                   stop: no private key is needed and nothing is signed.
#                   tools/dfu_package.py signs the result later
#   --no-lto        build without dfu/release.conf (size comparison only)
#   --margin BYTES  size-gate margin passed to dfu_package.py
# Environment:
#   FLUXBOT_SIGNING_KEY  signing key (.pem). Required unless --dev-key or
#                        --build-only is given. A unit given an MCUboot built
#                        with the dev key accepts any image signed with that
#                        published key.
#   DFU_OUT              output directory (default /tmp/fluxbot-dfu)
#   EXTRA_OVERLAY        extra application overlay(s), ';'-separated, e.g.
#                        an extra board overlay from boards/
#
# Outputs go to $DFU_OUT (see dfu_package.py). Never point DFU_OUT at
# firmware/build/, which belongs to the Windows side.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
FW="$(cd "$HERE/.." && pwd)"
LTO=1
DEVKEY=0
BUILD_ONLY=""
MARGIN=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dev-key) DEVKEY=1 ;;
    --build-only) BUILD_ONLY="${2:?--build-only needs a public key file}"; shift ;;
    --no-lto) LTO=0 ;;
    --margin) MARGIN=(--margin "$2"); shift ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done

# shellcheck source=/dev/null
source "$HERE/buildenv.sh" >/dev/null
MCUBOOT_DIR="$(cd "$ZEPHYR_BASE/../bootloader/mcuboot" && pwd)"
DEV_KEY="$MCUBOOT_DIR/root-ec-p256.pem"
if (( DEVKEY )) && [[ -n "$BUILD_ONLY" ]]; then
  echo "!! --dev-key and --build-only exclude each other" >&2; exit 2
elif (( DEVKEY )); then
  KEY="$DEV_KEY"
elif [[ -n "$BUILD_ONLY" ]]; then
  KEY="$BUILD_ONLY"
else
  KEY="${FLUXBOT_SIGNING_KEY:-}"
  [[ -n "$KEY" ]] || { echo "!! set FLUXBOT_SIGNING_KEY, or pass --dev-key for a bench build" >&2; exit 1; }
fi
OUT="${DFU_OUT:-/tmp/fluxbot-dfu}"
BOARD=xiao_ble/nrf52840

[[ -f "$KEY" ]] || { echo "!! signing key not found: $KEY" >&2; exit 1; }
# Refuse a public key (or anything else) before either build starts: imgtool
# getpub accepts a public key, so the mistake would otherwise surface only at
# signing. Only the PEM header line is read.
KEY_HEADER="$(head -n 1 "$KEY" | tr -d '\r')"
case "${BUILD_ONLY:+public:}$KEY_HEADER" in
  "public:-----BEGIN PUBLIC KEY-----") ;;
  public:*) echo "!! --build-only takes a public key (PEM \"BEGIN PUBLIC KEY\"): $KEY" >&2; exit 1 ;;
  "-----BEGIN PRIVATE KEY-----"|"-----BEGIN ENCRYPTED PRIVATE KEY-----"|"-----BEGIN EC PRIVATE KEY-----") ;;
  *) echo "!! $KEY is not a private signing key: its first line must be a PEM" \
          "\"BEGIN PRIVATE KEY\", \"BEGIN ENCRYPTED PRIVATE KEY\" or \"BEGIN EC PRIVATE KEY\" header" \
          "(a public key cannot sign)" >&2
     exit 1 ;;
esac
KEY="$(cd "$(dirname "$KEY")" && pwd)/$(basename "$KEY")"
case "$(realpath -m "$OUT")/" in
  "$(realpath -m "$FW/build")"/*) echo "!! refusing to build into firmware/build/" >&2; exit 1 ;;
esac
TAG=()
if cmp -s "$KEY" "$DEV_KEY"; then
  (( DEVKEY )) || { echo "!! FLUXBOT_SIGNING_KEY is the published dev key; pass --dev-key for a bench build" >&2; exit 1; }
  echo "** Signing with the published NCS development key: bench builds only, never a field unit."
  TAG=(--tag devkey)
fi

# MCUboot only needs the public half; deriving it once means a passphrase-
# protected key is asked for here and at the two signing steps, never inside
# a build.
mkdir -p "$OUT"
PUBKEY="$OUT/signing-pub.pem"
python3 "$MCUBOOT_DIR/scripts/imgtool.py" getpub -k "$KEY" -e pem -o "$PUBKEY"

# Image version from firmware/VERSION, as MCUboot sees it (major.minor.patch+tweak).
ver_field() { sed -n "s/^$1 *= *//p" "$FW/VERSION"; }
VERSION="$(ver_field VERSION_MAJOR).$(ver_field VERSION_MINOR).$(ver_field PATCHLEVEL)+$(ver_field VERSION_TWEAK)"

APP_CONF="$FW/dfu/dfu.conf"
(( LTO )) && APP_CONF="$APP_CONF;$FW/dfu/release.conf"
APP_OVERLAY="$FW/dfu/chainload.overlay${EXTRA_OVERLAY:+;$EXTRA_OVERLAY}"

echo ">> MCUboot -> $OUT/build-mcuboot"
west build -b "$BOARD" --no-sysbuild -p always -d "$OUT/build-mcuboot" "$MCUBOOT_DIR/boot/zephyr" -- \
  "-DEXTRA_CONF_FILE=$FW/dfu/mcuboot.conf" \
  "-DEXTRA_DTC_OVERLAY_FILE=$FW/dfu/chainload.overlay;$FW/dfu/mcuboot.overlay" \
  "-DCONFIG_BOOT_SIGNATURE_KEY_FILE=\"$PUBKEY\""

echo ">> application $VERSION (LTO=$LTO) -> $OUT/build-app"
west build -b "$BOARD" --no-sysbuild -p always -d "$OUT/build-app" "$FW" -- \
  "-DEXTRA_CONF_FILE=$APP_CONF" \
  "-DEXTRA_DTC_OVERLAY_FILE=$APP_OVERLAY"

if [[ -n "$BUILD_ONLY" ]]; then
  echo ">> built, not signed: $OUT/build-mcuboot and $OUT/build-app"
  exit 0
fi

python3 "$HERE/dfu_package.py" \
  --app-build "$OUT/build-app" --mcuboot-build "$OUT/build-mcuboot" \
  --mcuboot-dir "$MCUBOOT_DIR" --uf2conv "$ZEPHYR_BASE/scripts/build/uf2conv.py" \
  --key "$KEY" --verify-key "$PUBKEY" --version "$VERSION" --out "$OUT" "${TAG[@]}" "${MARGIN[@]}"
