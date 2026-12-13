#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Decode Cortex-M (ARMv7-M / nRF52840 M4) fault status registers into plain English.

Usage: decode_fault.py CFSR [HFSR [MMFAR [BFAR]]]   (values hex, e.g. 0x00000400)
"""
import sys

def bits(val, table):
    return [name for bit, name in table.items() if val & (1 << bit)]

CFSR_MM = {0: "IACCVIOL (instr access violation)", 1: "DACCVIOL (data access violation)",
           3: "MUNSTKERR (unstack fault)", 4: "MSTKERR (stacking fault)",
           5: "MLSPERR (FP lazy-state fault)", 7: "MMARVALID (MMFAR valid)"}
CFSR_BF = {8: "IBUSERR (instr bus error)", 9: "PRECISERR (precise data bus error)",
           10: "IMPRECISERR (imprecise data bus error)", 11: "UNSTKERR (unstack fault)",
           12: "STKERR (stacking fault)", 13: "LSPERR (FP lazy-state fault)",
           15: "BFARVALID (BFAR valid)"}
CFSR_UF = {16: "UNDEFINSTR (undefined instruction)", 17: "INVSTATE (invalid EPSR/T-bit)",
           18: "INVPC (invalid PC on exc return)", 19: "NOCP (no coprocessor)",
           24: "UNALIGNED (unaligned access)", 25: "DIVBYZERO (divide by zero)"}
HFSR_T  = {1: "VECTTBL (vector table read fault)", 30: "FORCED (escalated config fault)",
           31: "DEBUGEVT (debug event)"}

def main():
    if len(sys.argv) < 2:
        print("usage: decode_fault.py CFSR [HFSR [MMFAR [BFAR]]]"); return 2
    g = lambda i: int(sys.argv[i], 16) if len(sys.argv) > i and sys.argv[i] not in ("", "0x") else 0
    cfsr, hfsr, mmfar, bfar = g(1), g(2), g(3), g(4)
    mm, bf, uf = cfsr & 0xFF, (cfsr >> 8) & 0xFF, (cfsr >> 16) & 0xFFFF

    print(f"--- fault decode  CFSR={cfsr:#010x} HFSR={hfsr:#010x} ---")
    if cfsr == 0 and hfsr == 0:
        print("  (no fault bits set — not a fault halt, or registers already cleared)")
        return 0
    for label, val, table in (("MemManage", cfsr, CFSR_MM), ("BusFault", cfsr, CFSR_BF),
                              ("UsageFault", cfsr, CFSR_UF), ("HardFault", hfsr, HFSR_T)):
        hits = bits(val, table)
        if hits:
            print(f"  [{label}]")
            for h in hits:
                print(f"    - {h}")
    if cfsr & (1 << 7):
        print(f"  faulting data address (MMFAR) = {mmfar:#010x}")
    if cfsr & (1 << 15):
        print(f"  faulting data address (BFAR)  = {bfar:#010x}")
    if hfsr & (1 << 30):
        print("  note: FORCED — a configurable fault escalated to HardFault "
              "(check the CFSR bits above for the original cause)")
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
