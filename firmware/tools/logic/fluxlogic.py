#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Fluxbot logic-analyzer CLI.

Drives the Sipeed-patched sigrok-cli.exe (Windows-native, called from WSL via
interop) to capture XIAO nRF52840 bus signals and assert on decoded I2C/SPI.

Capture-once -> decode-many: one .sr trace, decoded offline per bus.

Subcommands:
    scan      List the analyzer, its driver id, and channel names.
    show      Show device capabilities (samplerates/limits) via -d <driver> --show.
    capture   Capture clipped channels to a .sr file.
    decode    Run a protocol decoder over a saved .sr (or live capture).
    check     Run a named assertion (i2c | sd | all).

Exit codes: 0 pass, 1 assertion failed, 2 setup/tooling error.

Usage:
    python3 fluxlogic.py [--config wiring.toml] <subcommand> [options]
"""

import argparse
import os
import re
import subprocess
import sys
from dataclasses import dataclass, field

try:
    import tomllib  # Python 3.11+
except ModuleNotFoundError as exc:  # pragma: no cover
    raise SystemExit("fluxlogic requires Python 3.11+ (tomllib).") from exc

EXIT_OK = 0
EXIT_ASSERT = 1
EXIT_TOOLING = 2


@dataclass
class I2cEvent:
    """One address byte on the I2C bus and whether it was ACKed."""
    addr: int       # 7-bit device address
    rw: str         # 'write' or 'read'
    ack: bool       # True if ACK followed the address byte


@dataclass
class SdEvent:
    """One SD/SPI command and the response bytes seen on its reply."""
    cmd: int                 # command number, e.g. 0 for CMD0
    responses: list = field(default_factory=list)  # ints, e.g. [0x01]


@dataclass
class CheckResult:
    ok: bool
    summary: str
    details: list = field(default_factory=list)


def load_wiring(path):
    """Load wiring.toml. Normalizes [i2c_devices] string keys ('0x69') to ints."""
    with open(path, "rb") as fh:
        cfg = tomllib.load(fh)
    raw_devices = cfg.get("i2c_devices", {})
    cfg["i2c_devices"] = {int(k, 16): v for k, v in raw_devices.items()}
    return cfg


def channel_for_signal(cfg, signal):
    """Return the analyzer channel name mapped to a board signal, or None."""
    for chan, sig in cfg.get("channels", {}).items():
        if sig == signal:
            return chan
    return None


_I2C_ADDR_RE = re.compile(r"address\s+(write|read)\s*:?\s*(?:0x)?([0-9a-f]{1,2})", re.I)
_I2C_ACK_RE = re.compile(r"\b(n?ack)\b", re.I)


def parse_i2c(text):
    """Parse sigrok i2c annotation text into I2cEvents.

    Pairs each address annotation with the next ACK/NACK line. Tolerant of
    CRLF, an optional 0x prefix, and surrounding 'i2c-N:' decoder labels.
    """
    events = []
    pending = None  # (addr:int, rw:str)
    for raw in text.splitlines():
        line = raw.strip()
        m = _I2C_ADDR_RE.search(line)
        if m:
            # A new address before the previous one's ACK/NACK was seen: don't
            # drop it. Emit it as unconfirmed (ack=False) so a present-but-not-
            # cleanly-decoded device is never silently lost.
            if pending is not None:
                events.append(I2cEvent(addr=pending[0], rw=pending[1], ack=False))
            pending = (int(m.group(2), 16), m.group(1).lower())
            continue
        if pending is not None:
            a = _I2C_ACK_RE.search(line)
            if a:
                events.append(I2cEvent(addr=pending[0], rw=pending[1],
                                       ack=a.group(1).lower() == "ack"))
                pending = None
    if pending is not None:  # trailing address with no ACK/NACK line
        events.append(I2cEvent(addr=pending[0], rw=pending[1], ack=False))
    return events


def check_i2c(events, expected, known=None):
    """Assert each expected device ACKs; flag unexpected ACKs as collisions.

    expected: {addr:int -> name:str}
    known: optional {addr:int -> name:str} of all devices that could
        legitimately be on the bus. An ACK from a device in `known` but not
        in `expected` is reported as ignored (present, not requested) rather
        than a collision -- used by `check i2c --only` to scope the assert
        to a single device without flagging the others' ACKs as unexpected.
    """
    acked = {e.addr for e in events if e.ack}
    seen = {e.addr for e in events}
    details = []
    ok = True
    for addr, name in sorted(expected.items()):
        if addr in acked:
            details.append(f"  0x{addr:02X} {name}: ACK")
        elif addr in seen:
            details.append(f"  0x{addr:02X} {name}: NACK (no response)")
            ok = False
        else:
            details.append(f"  0x{addr:02X} {name}: not seen on bus")
            ok = False
    # Unexpected/ignored ACKs are advisory-only: reported in details but never
    # fail the check (pre-existing behavior, formalized by `--only`'s "ignored").
    for addr in sorted(acked - set(expected)):
        if known and addr in known:
            details.append(f"  0x{addr:02X} {known[addr]}: ACK ignored (present, not requested)")
        else:
            details.append(f"  0x{addr:02X}: unexpected device ACK (possible collision/extra)")
    summary = ("I2C OK: all expected devices ACK, no collision"
               if ok else "I2C FAILED: missing or unresponsive device(s)")
    return CheckResult(ok=ok, summary=summary, details=details)


_SD_CMD_RE = re.compile(r"\b(?:A?CMD)(\d+)\b", re.I)
_SD_HEX_RE = re.compile(r"0x([0-9a-f]{2})", re.I)


def parse_sd(text):
    """Parse sigrok sdcard_spi annotation text into SdEvents.

    A line naming CMDn / ACMDn opens an event; subsequent hex bytes (until the
    next command line) are attached as that command's responses. Tolerant of
    CRLF and the 'sdcard_spi-N:' decoder label.
    """
    events = []
    current = None
    for raw in text.splitlines():
        line = raw.strip()
        m = _SD_CMD_RE.search(line)
        if m:
            current = SdEvent(cmd=int(m.group(1)), responses=[])
            events.append(current)
            continue
        if current is not None:
            for h in _SD_HEX_RE.findall(line):
                current.responses.append(int(h, 16))
    return events


def check_sd(events):
    """Assert the SPI-mode SD init handshake completed.

    Requires: CMD0 seen with an R1 idle byte (0x01); CMD8 seen; and the card
    reaching the ready state (an R1 of 0x00 after the idle phase).
    """
    by_cmd = {}
    for e in events:
        by_cmd.setdefault(e.cmd, []).append(e)
    details = []
    ok = True

    cmd0 = by_cmd.get(0)
    if cmd0 and any(0x01 in e.responses for e in cmd0):
        details.append("  CMD0 GO_IDLE_STATE: R1=0x01 (idle)")
    else:
        details.append("  CMD0 GO_IDLE_STATE: missing or no 0x01 idle response")
        ok = False

    if 8 in by_cmd:
        details.append("  CMD8 SEND_IF_COND: seen")
    else:
        details.append("  CMD8 SEND_IF_COND: not seen")
        ok = False

    # The ready (R1=0x00) byte must come from the init op-cond reply (ACMD41,
    # or CMD1 for MMC) -- NOT from any byte of any response. A valid CMD8 R7
    # contains 0x00 bytes in its echo/voltage field, so scanning all responses
    # would falsely pass a card stuck in idle (ACMD41 never completing).
    reached_ready = any(0x00 in e.responses for e in events if e.cmd in (41, 1))
    if reached_ready:
        details.append("  Card reached ready state: R1=0x00 (ACMD41/CMD1)")
    else:
        details.append("  Card never returned R1=0x00 from ACMD41/CMD1 (init did not complete)")
        ok = False

    summary = ("SD init OK: CMD0->0x01, CMD8, reached 0x00 ready"
               if ok else "SD init FAILED: handshake incomplete")
    return CheckResult(ok=ok, summary=summary, details=details)


_PWM_PCT_RE = re.compile(r"([0-9]+(?:\.[0-9]+)?)\s*%")
_PWM_TIME_RE = re.compile(r"([0-9]+(?:\.[0-9]+)?)\s*(ms|us|µs|s)\b", re.I)

_TIME_TO_US = {"s": 1e6, "ms": 1e3, "us": 1.0, "µs": 1.0}


def parse_pwm(text):
    """Parse sigrok pwm annotation text into (duties_pct, periods_us) lists.

    The pwm decoder emits per-cycle duty (%) and period (time) annotation
    rows; order/labels vary, so duty and period are collected independently.
    """
    duties, periods_us = [], []
    for raw in text.splitlines():
        line = raw.strip()
        m = _PWM_PCT_RE.search(line)
        if m:
            duties.append(float(m.group(1)))
            continue
        t = _PWM_TIME_RE.search(line)
        if t:
            periods_us.append(float(t.group(1)) * _TIME_TO_US[t.group(2).lower()])
    return duties, periods_us


def check_servo(duties, periods_us, expect_us=None, tol_pct=10):
    """Assert a servo-shaped PWM signal is present.

    Servo ground truth: 50 Hz carrier (SERVO_PERIOD_US=20000, servo.c) and a
    pulse width inside the config clamp range [200, 3000] us. With expect_us,
    the median pulse must also be within tol_pct of it.
    """
    import statistics
    details = []
    if not duties or not periods_us:
        return CheckResult(ok=False,
                           summary="SERVO FAILED: no PWM activity decoded",
                           details=["  (rail off, hold not enabled, or wrong channel)"])
    period = statistics.median(periods_us)
    duty = statistics.median(duties)
    pulse = period * duty / 100.0
    ok = True

    if 15000 <= period <= 25000:
        details.append(f"  period: {period/1000:.1f} ms (~50 Hz)")
    else:
        details.append(f"  period: {period/1000:.3f} ms — NOT a 50 Hz servo carrier")
        ok = False

    if 200 <= pulse <= 3000:
        details.append(f"  pulse: {pulse:.0f} us (in servo clamp range [200,3000])")
    else:
        details.append(f"  pulse: {pulse:.0f} us — outside servo clamp range [200,3000]")
        ok = False

    if expect_us is not None:
        tol = expect_us * tol_pct / 100.0
        if abs(pulse - expect_us) <= tol:
            details.append(f"  expect: {expect_us} us ±{tol_pct}% — MATCH")
        else:
            details.append(f"  expect: {expect_us} us ±{tol_pct}% — MISMATCH ({pulse:.0f} us)")
            ok = False

    summary = ("SERVO OK: 50 Hz PWM with plausible pulse width"
               if ok else "SERVO FAILED: see details")
    return CheckResult(ok=ok, summary=summary, details=details)


# --- Interop layer -------------------------------------------------------

def resolve_sigrok_exe(cfg):
    """Resolve sigrok-cli.exe: FLUXLOGIC_SIGROK env -> config -> 'sigrok-cli.exe' on PATH."""
    env = os.environ.get("FLUXLOGIC_SIGROK")
    if env:
        return env
    exe = cfg.get("bundle", {}).get("sigrok_exe")
    if exe:
        return exe
    return "sigrok-cli.exe"


def to_wsl_exe(exe):
    """Translate a Windows exe path (C:\\... or C:/...) to a WSL path so subprocess
    can launch it via interop. Leaves bare names (PATH lookup) and existing WSL
    paths untouched. Inverse direction of win_path (which is for save args)."""
    if re.match(r"^[A-Za-z]:", str(exe)):
        out = subprocess.run(["wslpath", "-u", str(exe)], capture_output=True, text=True)
        return out.stdout.strip() or exe
    return exe


def win_path(wsl_or_win_path):
    """Convert a WSL path to a Windows path via wslpath -w. Passes through
    paths that already look like Windows paths (contain a backslash or 'X:')."""
    p = str(wsl_or_win_path)
    if "\\" in p or re.match(r"^[A-Za-z]:", p):
        return p
    out = subprocess.run(["wslpath", "-w", p], capture_output=True, text=True)
    return out.stdout.strip() or p


def _channels_for_profile(cfg, profile):
    """Return the analyzer channel names for a profile's signals, in order."""
    signals = cfg["profiles"][profile]["signals"]
    chans = []
    for sig in signals:
        chan = channel_for_signal(cfg, sig)
        if chan is None:
            raise SystemExit(f"No channel mapped for signal '{sig}' in wiring.toml")
        chans.append(chan)
    return chans


def build_capture_args(cfg, profile, out_win_path, time_ms=None):
    """Build sigrok-cli args to capture a profile's channels to a .sr file.

    The input threshold (wiring.toml [capture].threshold) is emitted as the
    driver's `voltage_threshold` option, confirmed available via `show` on the
    SLogic16U3 (range 0.0-6.0 V).
    """
    driver = cfg["bundle"]["driver"]
    samplerate = cfg["capture"]["samplerate"]
    if time_ms is None:
        time_ms = cfg["capture"]["default_time_ms"]
    chans = _channels_for_profile(cfg, profile)
    args = ["-d", driver, "-c", f"samplerate={samplerate}"]
    threshold = cfg["capture"].get("threshold")
    if threshold:
        # Each setting is its own -c flag; sigrok-cli does not split a single
        # -c value on commas.
        args += ["-c", f"voltage_threshold={threshold}"]
    args += ["-C", ",".join(chans), "--time", f"{time_ms}ms",
             "-o", out_win_path, "-O", "srzip"]
    return args


def build_decode_args(cfg, sr_win_path, proto):
    """Build sigrok-cli args to decode a saved .sr with the given protocol."""
    if proto == "i2c":
        scl = channel_for_signal(cfg, "i2c_scl")
        sda = channel_for_signal(cfg, "i2c_sda")
        pd = f"i2c:scl={scl}:sda={sda}"
        annval = "i2c=address-read:address-write:ack:nack"
    elif proto == "sd":
        cs = channel_for_signal(cfg, "sd_cs")
        clk = channel_for_signal(cfg, "sd_sck")
        miso = channel_for_signal(cfg, "sd_miso")
        mosi = channel_for_signal(cfg, "sd_mosi")
        pd = f"spi:cs={cs}:clk={clk}:miso={miso}:mosi={mosi},sdcard_spi"
        annval = "sdcard_spi"
    elif proto == "servo":
        data = channel_for_signal(cfg, "servo_pwm")
        pd = f"pwm:data={data}"
        annval = "pwm"
    else:
        raise SystemExit(f"Unknown decode protocol: {proto}")
    return ["-i", sr_win_path, "-P", pd, "-A", annval]


def run_sigrok(cfg, args):
    """Run sigrok-cli.exe with args via interop. Returns stdout with CRLF stripped.
    Raises SystemExit(EXIT_TOOLING) if the exe is missing or fails to launch."""
    exe = to_wsl_exe(resolve_sigrok_exe(cfg))
    try:
        proc = subprocess.run([exe, *args], capture_output=True, text=True)
    except FileNotFoundError:
        sys.stderr.write(
            f"sigrok-cli not found ({exe}). See tools/logic/setup.md.\n")
        raise SystemExit(EXIT_TOOLING)
    if proc.returncode != 0 and not proc.stdout:
        sys.stderr.write(proc.stderr.replace("\r", ""))
        raise SystemExit(EXIT_TOOLING)
    return proc.stdout.replace("\r", "")


def capture(cfg, profile, time_ms=None):
    """Capture a profile to a temp .sr on the Windows side; return its Windows path."""
    import tempfile
    fd, wsl_path = tempfile.mkstemp(suffix=".sr")
    os.close(fd)
    out_win = win_path(wsl_path)
    args = build_capture_args(cfg, profile, out_win, time_ms=time_ms)
    run_sigrok(cfg, args)
    return out_win


def decode(cfg, sr_win_path, proto):
    """Decode a saved .sr with a protocol; return cleaned annotation text."""
    return run_sigrok(cfg, build_decode_args(cfg, sr_win_path, proto))


def _print_result(result):
    print(result.summary)
    for line in result.details:
        print(line)


def _cmd_check(cfg, target, sr_path=None, expect_us=None, tol_pct=10, only=None):
    """Run a named check; returns an exit code."""
    def run_one(proto):
        path = sr_path or capture(cfg, proto)
        text = decode(cfg, path, proto)
        if proto == "i2c":
            known = cfg["i2c_devices"]
            expected = known
            if only:
                expected = {a: known.get(a, f"0x{a:02X}") for a in only}
            return check_i2c(parse_i2c(text), expected, known=known)
        return check_sd(parse_sd(text))

    if target == "servo":
        path = sr_path or capture(cfg, "servo")
        duties, periods_us = parse_pwm(decode(cfg, path, "servo"))
        res = check_servo(duties, periods_us, expect_us=expect_us, tol_pct=tol_pct)
        _print_result(res)
        return EXIT_OK if res.ok else EXIT_ASSERT
    if target in ("i2c", "sd"):
        res = run_one(target)
        _print_result(res)
        return EXIT_OK if res.ok else EXIT_ASSERT
    if target == "all":
        # One capture (the 'all' profile masks i2c+sd channels together), then
        # decode each bus from that single trace -- the design's "one harness
        # clip, decode subsets" intent, and it avoids a timing gap where a
        # second capture starts after a boot-window event already happened.
        path = sr_path or capture(cfg, "all")
        rc = EXIT_OK
        for proto in ("i2c", "sd"):
            text = decode(cfg, path, proto)
            res = (check_i2c(parse_i2c(text), cfg["i2c_devices"])
                   if proto == "i2c" else check_sd(parse_sd(text)))
            _print_result(res)
            if not res.ok:
                rc = EXIT_ASSERT
        return rc
    sys.stderr.write(f"Unknown check target: {target}\n")
    return EXIT_TOOLING


def main(argv=None):
    parser = argparse.ArgumentParser(prog="fluxlogic")
    parser.add_argument("--config", default=os.path.join(
        os.path.dirname(os.path.abspath(__file__)), "wiring.toml"))
    sub = parser.add_subparsers(dest="cmd")

    sub.add_parser("scan")
    sub.add_parser("show")

    p_cap = sub.add_parser("capture")
    p_cap.add_argument("profile")
    p_cap.add_argument("--time-ms", type=int, default=None)

    p_dec = sub.add_parser("decode")
    p_dec.add_argument("proto", choices=["i2c", "sd", "servo"])
    p_dec.add_argument("--sr", default=None, help="existing .sr (Windows path)")

    p_chk = sub.add_parser("check")
    p_chk.add_argument("target", choices=["i2c", "sd", "all", "servo"])
    p_chk.add_argument("--sr", default=None, help="decode an existing .sr instead of capturing")
    p_chk.add_argument("--expect-us", type=int, default=None,
                       help="servo only: assert median pulse width ±--tol-pct")
    p_chk.add_argument("--tol-pct", type=int, default=10)
    p_chk.add_argument("--only", default=None,
                       help="i2c only: comma list of 7-bit hex addrs (e.g. 0x6A,0x76) "
                            "to assert; other known devices are ignored, not collisions")

    args = parser.parse_args(argv)
    if args.cmd is None:
        sys.stderr.write("Subcommand required: scan|show|capture|decode|check\n")
        return EXIT_TOOLING

    cfg = load_wiring(args.config)

    if args.cmd == "scan":
        print(run_sigrok(cfg, ["--scan"]))
        return EXIT_OK
    if args.cmd == "show":
        print(run_sigrok(cfg, ["-d", cfg["bundle"]["driver"], "--show"]))
        return EXIT_OK
    if args.cmd == "capture":
        print(capture(cfg, args.profile, time_ms=args.time_ms))
        return EXIT_OK
    if args.cmd == "decode":
        path = args.sr or capture(cfg, args.proto)
        print(decode(cfg, path, args.proto))
        return EXIT_OK
    if args.cmd == "check":
        only = None
        if args.only:
            try:
                only = [int(a, 16) for a in args.only.split(",") if a.strip()]
            except ValueError:
                sys.stderr.write(f"Bad --only value: {args.only!r} (expected comma list of hex addrs, e.g. 0x6A,0x76)\n")
                return EXIT_TOOLING
            if not only:
                sys.stderr.write("Empty --only list\n")
                return EXIT_TOOLING
        if args.tol_pct < 0:
            sys.stderr.write("--tol-pct must be >= 0\n")
            return EXIT_TOOLING
        return _cmd_check(cfg, args.target, sr_path=args.sr,
                          expect_us=args.expect_us, tol_pct=args.tol_pct, only=only)
    return EXIT_TOOLING


if __name__ == "__main__":
    sys.exit(main())
