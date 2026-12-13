#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Package a DFU build: size gate, signing, first-install UF2.

Called by tools/build_dfu.sh after it has built MCUboot and the application
for the chain-load layout (dfu/chainload.overlay). Writes into --out:

  fluxbot-<ver>-update.bin         signed image for an over-the-air upload
                                   (MCUmgr, lands in slot1, test swap)
  fluxbot-<ver>-first-install.uf2  MCUboot + the same image, padded and
                                   confirmed in slot0, with the rest of slot0
                                   and slot1 blanked up to 0xEA000 (the UF2
                                   bootloader's write limit); drag-drop onto
                                   the UF2 drive to move a unit onto MCUboot
                                   (or to recover one)
  fluxbot-<ver>-first-install.hex  the same bytes, for a J-Link load
  fluxbot-<ver>-app.elf            the matching ELF, for gdb

Needs the NCS toolchain Python (intelhex, and imgtool's dependencies), i.e.
run it with tools/buildenv.sh sourced.
"""

import argparse
import hashlib
import os
import subprocess
import sys

from intelhex import IntelHex

# Layout, as in dfu/chainload.overlay.
MCUBOOT_START = 0x27000
SLOT0_START, SLOT0_SIZE = 0x33000, 0x5D000
SLOT1_START, SLOT1_SIZE = 0x90000, 0x5C000
STORAGE_START = 0xEC000
# The XIAO's Adafruit UF2 bootloader (0.6.1) writes only below its
# USER_FLASH_END, 0xF4000 less a 40 KB app-data reserve. A block at or above
# it is refused and never counted, so a UF2 reaching it never completes and
# the drive just sits there. The first install therefore stops here; the last
# 8 KB of slot1 below STORAGE_START keep whatever they held.
UF2_WRITE_END = 0xEA000
SECTOR = 0x1000
HEADER_SIZE = 0x200
ALIGN = 4

# Largest application .bin which imgtool accepts for slot1 with the arguments
# below (found by binary search against imgtool's own check, 2026-12-01).
SLOT1_LIMIT = 375_529
# Fail the build when the image comes within this much of the limit, so
# growth is seen a release before it stops an update.
DEFAULT_MARGIN = 16 * 1024

UF2_FAMILY_NRF52840 = "0xADA52840"


def run(cmd):
    print(">>", " ".join(cmd), flush=True)
    subprocess.run(cmd, check=True)


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        h.update(f.read())
    return h.hexdigest()


def main():
    p = argparse.ArgumentParser(description=__doc__,
                                formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--app-build", required=True, help="application build dir")
    p.add_argument("--mcuboot-build", required=True, help="MCUboot build dir")
    p.add_argument("--mcuboot-dir", required=True, help="MCUboot source (for imgtool)")
    p.add_argument("--uf2conv", required=True, help="path to Zephyr's uf2conv.py")
    p.add_argument("--key", required=True, help="signing key (.pem)")
    p.add_argument("--verify-key", help="public key to verify with (default: --key)")
    p.add_argument("--version", required=True, help="image version, e.g. 0.21.0+0")
    p.add_argument("--out", required=True, help="output directory")
    p.add_argument("--tag", help="extra name part, e.g. devkey for bench-key builds")
    p.add_argument("--margin", type=int, default=DEFAULT_MARGIN,
                   help=f"minimum spare bytes below {SLOT1_LIMIT} (default {DEFAULT_MARGIN})")
    a = p.parse_args()

    app_bin = os.path.join(a.app_build, "zephyr", "zephyr.bin")
    app_hex = os.path.join(a.app_build, "zephyr", "zephyr.hex")
    app_elf = os.path.join(a.app_build, "zephyr", "zephyr.elf")
    mcuboot_hex = os.path.join(a.mcuboot_build, "zephyr", "zephyr.hex")
    imgtool = os.path.join(a.mcuboot_dir, "scripts", "imgtool.py")
    py = sys.executable
    os.makedirs(a.out, exist_ok=True)

    # Size gate.
    size = os.path.getsize(app_bin)
    spare = SLOT1_LIMIT - size
    print(f"Application image: {size} B, {spare} B below the slot limit of {SLOT1_LIMIT} B "
          f"(gate: {a.margin} B)")
    if spare < a.margin:
        sys.exit(f"!! size gate: only {spare} B spare, less than {a.margin} B. "
                 "Shrink the image before it ships; the slot size cannot change on "
                 "deployed units.")

    # The application must start at slot0 + header, or MCUboot cannot run it.
    ih = IntelHex(app_hex)
    if ih.minaddr() != SLOT0_START:
        sys.exit(f"!! application hex starts at 0x{ih.minaddr():X}, expected 0x{SLOT0_START:X}: "
                 "was it built with dfu/chainload.overlay and dfu/dfu.conf?")

    base = f"fluxbot-{a.version.split('+')[0]}" + (f"-{a.tag}" if a.tag else "")
    sign = [py, imgtool, "sign", "--key", a.key, "--header-size", hex(HEADER_SIZE),
            "--align", str(ALIGN), "--version", a.version]

    # Over-the-air update: sized for slot1, not padded; MCUboot writes the
    # trailer when the upload is marked for test.
    update_bin = os.path.join(a.out, f"{base}-update.bin")
    run(sign + ["--slot-size", hex(SLOT1_SIZE), "--max-sectors", str(SLOT1_SIZE // SECTOR),
                app_bin, update_bin])

    # First install: padded and confirmed in slot0, so MCUboot starts it at
    # once and never treats it as a test image.
    slot0_hex = os.path.join(a.out, f"{base}-slot0-confirmed.hex")
    run(sign + ["--slot-size", hex(SLOT0_SIZE), "--max-sectors", str(SLOT0_SIZE // SECTOR),
                "--pad", "--confirm", app_hex, slot0_hex])

    for img in (update_bin, slot0_hex):
        run([py, imgtool, "verify", "--key", a.verify_key or a.key, img])

    merged = IntelHex(mcuboot_hex)
    if merged.minaddr() != MCUBOOT_START or merged.maxaddr() >= SLOT0_START:
        sys.exit(f"!! MCUboot hex spans 0x{merged.minaddr():X}-0x{merged.maxaddr():X}, "
                 f"outside 0x{MCUBOOT_START:X}-0x{SLOT0_START:X}")
    merged.merge(IntelHex(slot0_hex), overlap="error")
    # Blank every hole up to the UF2 bootloader's write limit: stale bytes from
    # an older or debug image at the end of slot0 or in slot1 could otherwise
    # sit where MCUboot reads a trailer. Slot1's header at SLOT1_START is
    # blanked, so a stale trailer in its unwritten last 8 KB fails MCUboot's
    # image check and slot0 boots; an MCUmgr upload erases it anyway. Nothing
    # at or above STORAGE_START is written, so bonds and settings stay.
    cursor = MCUBOOT_START
    for seg_start, seg_end in merged.segments() + [(UF2_WRITE_END, UF2_WRITE_END)]:
        for addr in range(cursor, min(seg_start, UF2_WRITE_END)):
            merged[addr] = 0xFF
        cursor = max(cursor, seg_end)
    if merged.maxaddr() >= UF2_WRITE_END:
        sys.exit(f"!! merged image reaches 0x{UF2_WRITE_END:X}, which the UF2 bootloader "
                 "will not write; refusing to package")

    first_hex = os.path.join(a.out, f"{base}-first-install.hex")
    first_uf2 = os.path.join(a.out, f"{base}-first-install.uf2")
    merged.write_hex_file(first_hex)
    run([py, a.uf2conv, "-c", "-f", UF2_FAMILY_NRF52840, "-o", first_uf2, first_hex])

    elf_out = os.path.join(a.out, f"{base}-app.elf")
    with open(app_elf, "rb") as src, open(elf_out, "wb") as dst:
        dst.write(src.read())
    os.remove(slot0_hex)

    print("\nOutputs:")
    for f in (update_bin, first_uf2, first_hex, elf_out):
        print(f"  {f}  {os.path.getsize(f)} B  sha256 {sha256(f)[:16]}")
    print(f"  span of the first install: 0x{merged.minaddr():X}-0x{merged.maxaddr():X}")


if __name__ == "__main__":
    main()
