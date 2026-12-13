# firmware/tools/logic — Fluxbot logic-analyzer captures

Commands below run from `firmware/`.

CLI-driven, scriptable logic captures of Fluxbot bus signals using a Sipeed
SLogic16U3 and `sigrok-cli.exe`. Runs from WSL via Windows interop; the analyzer
stays on Windows (no usbipd). See `setup.md` for the one-time bundle setup.

## Wiring convention

Logic is 3.3 V — the analyzer threshold is set in `wiring.toml`. Clip the harness per this
map, then confirm/adjust the analyzer channel names in `wiring.toml` against
`fluxlogic.py scan` (the analyzer's channel names are NOT the XIAO labels).

The XIAO pins below follow the default overlay (the rev 1.0 board).

| Board signal   | XIAO pin | nRF GPIO | Bus            | wiring.toml signal |
|----------------|----------|----------|----------------|--------------------|
| I²C SDA        | D4       | P0.04    | I²C 100 kHz    | `i2c_sda`          |
| I²C SCL        | D5       | P0.05    | I²C            | `i2c_scl`          |
| SD SCK         | D8       | P1.13    | SPI 4 MHz      | `sd_sck`           |
| SD MISO        | D9       | P1.14    | SPI            | `sd_miso`          |
| SD MOSI        | D10      | P1.15    | SPI            | `sd_mosi`          |
| SD CS          | D7       | P1.12    | SPI (cs-gpios) | `sd_cs`            |
| SD power EN    | D6       | P1.11    | load switch    | `sd_en`            |
| Servo PWM      | D0       | P0.02    | 50 Hz          | `servo_pwm`        |
| 5V buck EN     | D2       | P0.28    | servo rail     | `buck5v_en`        |
| Reed switch    | D1       | P0.03    | wake source    | `reed`             |
| Hall out       | D3       | P0.29    | shared w/ batt ADC (AIN5) | `hall` |

The reed/hall channels (D13/D14 in `wiring.toml`) are placeholders, free to
reassign when the physical clip-up happens.

## Usage

```bash
# Inspect the analyzer (run once after setup; reconcile wiring.toml)
python3 tools/logic/fluxlogic.py scan
python3 tools/logic/fluxlogic.py show

# North-star checks (capture + decode + assert). Exit 0 pass / 1 fail / 2 tooling.
python3 tools/logic/fluxlogic.py check i2c   # Sunrise CO2 @0x6A, DS3231 @0x68, BME280 @0x76
python3 tools/logic/fluxlogic.py check sd    # SD SPI CMD0->0x01, CMD8, ->0x00 ready
python3 tools/logic/fluxlogic.py check all
python3 tools/logic/fluxlogic.py check servo [--expect-us N] [--tol-pct N]
                                              # 50 Hz PWM present, pulse in [200,3000] us;
                                              # --expect-us asserts median pulse width (default tol 10%)

# Scope check i2c to a single device — other known devices ACKing are reported
# as ignored, not flagged as a collision (e.g. exercising just the Sunrise CO2
# from the bench shell while RTC/BME280 sit idle):
python3 tools/logic/fluxlogic.py check i2c --only 0x6A

# Capture once, decode many (re-decode without re-capturing)
SR=$(python3 tools/logic/fluxlogic.py capture i2c --time-ms 3000)
python3 tools/logic/fluxlogic.py decode i2c --sr "$SR"

# Capture-only profile, no check: rails + switches, for eyeballing gating
# timing (e.g. sd_en around a power-cycle, buck5v_en around a lid move)
python3 tools/logic/fluxlogic.py capture power

# Raw passthrough
tools/logic/capture.sh --scan
```

Capture profiles (`wiring.toml` `[profiles.*]`): `i2c`, `sd`, `all` (i2c+sd in
one trace), `servo` (servo_pwm + buck5v_en), and `power` (buck5v_en, sd_en,
reed, hall — capture/eyeball only, no `check`).

## Live-device session run-sheet

Hard-won workflow + gotchas for capturing on a running Fluxbot. Read this before a fresh session.

**0. Power the board properly.** A J-Link does *not* power the target. SWD-only
*can* leave the 3.3 V rail sagging on backfeed through the I²C pull-ups (not a real
supply); if it drops below ~2.9 V the **Sunrise CO₂ (VBB min ~2.9 V) stops ACKing**
(`-EIO` at 0x6A) while BME280 (1.7 V) and DS3231 (2.3 V) keep working — a
misleading "only CO₂ is dead" symptom. **It is setup-dependent, not guaranteed:**
on a J-Link V13 the rail held at VTref 3.34 V and all three sensors
(incl. Sunrise 0x6A) ACKed on J-Link-only power. If you see CO₂-only failures,
check the rail voltage first and power via **USB or battery** to rule the rail out.

**1. Confirmed I²C addresses:** DS3231 RTC **0x68**, BME280 **0x76**, Senseair
Sunrise CO₂ **0x6A** (provisioned; factory default 0x68 collides with the RTC).

**2. Clip + scan.** Clip per the wiring map above (**common GND is essential**), then:
```bash
python3 tools/logic/fluxlogic.py scan    # device + channels D0..D15
python3 tools/logic/fluxlogic.py show    # samplerates 5-100 MHz; voltage_threshold
```

**3. Bus traffic is event-driven — a fixed-window capture on an idle device sees
nothing.** The device drives I²C/SPI only at boot and during sampling cycles, not
while idle in IDLE. Two ways to catch it:
- **Hardware trigger** (capture waits for activity): add `-t D5=f` (SCL falling) +
  `--samples N` to the raw `sigrok-cli.exe` call.
- **Force a boot via J-Link** while capturing (deterministic) — see step 4.

**4. Driving a boot via J-Link** (uses the scripts in `tools/`):
- Start an untriggered fixed-window capture in the background (e.g. `--samples
  75000000` at 5 MHz = 15 s), then force a boot a few seconds in.
- **`monitor reset` alone does NOT run the app** — with gdb attached it resets
  and leaves the core *halted at the reset vector* (PC in the MBR ~`0x0a80`, all
  GPRs zero, `CFSR=0 HFSR=0`). You must follow it with `monitor go`. The reliable
  invocation (the `tasklist.exe` server detection flakes under the capture's
  error-spam, falsely reporting "no server") is to call gdbrun directly — it only
  *warns* if it can't see the server, then proceeds:
  `bash tools/gdbrun.sh "monitor reset" "monitor go"`.
- Do **not** use `rttlog --reset` to trigger (it halts the target while reading
  RTT, wrecking bus timing).
- The `-t D5=f` software trigger works but spams `WaitForMultipleObjectsEx failed`
  continuously while waiting, which starves other Windows-interop calls (gdb
  resets fail) — prefer the untriggered fixed-window + timed reset above.
- If the device still does no I²C after a reset+go, stale debug state (FPB/DEMCR)
  may be faulting boot — `tools/clrdbg.sh` scrubs it and clean-boots while
  *preserving* the flashed firmware.
- **The boot self-test probes RTC, BME280 and the Sunrise**, so a single boot
  ACKs 0x68, 0x76, **and 0x6A** — `check i2c` passes (rc=0).

**5. Sunrise bench wiring** (if CO₂ shows MISSING / `-EIO` at 0x6A):
`EN → 3.3 V` (high enables; **GND = shutdown**), `COMSEL → GND` (selects I²C; wrong
= `-EIO`), `VBB → 3.3 V` (a *real* supply — backfeed through the pull-ups is not
enough), DVCC/nRDY unconnected. The fastest CO₂-presence check is the firmware's
own boot self-test log line.

## Tests

```bash
python3 -m pytest tools/logic/tests -v
```

The parse/assert layer is unit-tested offline against decoder-output fixtures —
no hardware needed. Only `scan`/`show`/`capture` touch the device.
