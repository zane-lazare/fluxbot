#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Check a signed DFU set from tools/dfu_package.py. Uses public data only.

Checks that the update image verifies with the release public key as the
expected version and is refused by another key, that the first-install file
carries the same image and an MCUboot built for that key, and that both hold
the expected boot banner and byte markers. Exits non-zero on any failure.

Needs the NCS toolchain Python, as dfu_package.py does.
"""

import argparse
import os
import subprocess
import sys

from cryptography.hazmat.primitives import serialization
from intelhex import IntelHex

MCUBOOT_START, SLOT0_START = 0x27000, 0x33000


def public_der(path):
    """The public half of a PEM key, in the DER form which MCUboot embeds."""
    with open(path, "rb") as f:
        raw = f.read()
    if b"PUBLIC KEY" in raw:
        key = serialization.load_pem_public_key(raw)
    else:
        key = serialization.load_pem_private_key(raw, None).public_key()
    return key.public_bytes(serialization.Encoding.DER,
                            serialization.PublicFormat.SubjectPublicKeyInfo)


def main():
    p = argparse.ArgumentParser(description=__doc__,
                                formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--update", required=True, help="fluxbot-<ver>-update.bin")
    p.add_argument("--first-install", required=True, help="fluxbot-<ver>-first-install.hex")
    p.add_argument("--mcuboot-dir", required=True, help="MCUboot source (for imgtool)")
    p.add_argument("--key", required=True, help="public key the set must verify with")
    p.add_argument("--other-key", required=True, help="key the set must be refused by")
    p.add_argument("--version", required=True, help="expected version, e.g. 0.21.0")
    p.add_argument("--commit", required=True, help="commit in the boot banner (12 hex digits)")
    p.add_argument("--word", action="append", default=[], type=lambda s: int(s, 0),
                   help="32-bit value the application must contain (repeatable)")
    a = p.parse_args()

    failed = False

    def check(what, ok):
        nonlocal failed
        failed |= not ok
        print(f"  {'PASS' if ok else 'FAIL'}  {what}")

    def imgtool_verify(key):
        r = subprocess.run([sys.executable, os.path.join(a.mcuboot_dir, "scripts", "imgtool.py"),
                            "verify", "--key", key, a.update],
                           capture_output=True, text=True)
        return r.stdout + r.stderr

    out = imgtool_verify(a.key)
    check(f"update verifies with {os.path.basename(a.key)} as {a.version}+0",
          "Image was correctly validated" in out
          and f"Image version: {a.version}+0" in out.splitlines())
    check(f"update is refused by {os.path.basename(a.other_key)}",
          "No signature found for the given key" in imgtool_verify(a.other_key))

    with open(a.update, "rb") as f:
        update = f.read()
    full = IntelHex(a.first_install)
    mcuboot = full.tobinstr(start=MCUBOOT_START, end=SLOT0_START - 1)
    check("first install: MCUboot is built for that key", public_der(a.key) in mcuboot)
    check("first install: MCUboot does not hold the other key",
          public_der(a.other_key) not in mcuboot)

    # Two signing runs share every byte but the signature (and, in slot0, the
    # padding after it), so compare the header and the application.
    body = int.from_bytes(update[8:10], "little") + int.from_bytes(update[12:16], "little")
    slot0 = full.tobinstr(start=SLOT0_START, size=len(update))
    check("first install: same application as the update", slot0[:body] == update[:body])

    banner = f"v{a.version}-{a.commit}".encode()
    check(f"boot banner {banner.decode()}", banner in update)
    for w in a.word:
        check(f"word 0x{w:08x}", w.to_bytes(4, "little") in update[:body])

    if failed:
        sys.exit("!! one or more checks failed")


if __name__ == "__main__":
    main()
