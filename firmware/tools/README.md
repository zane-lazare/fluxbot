# Open Fluxbot bench tools

These scripts flash, debug and observe the firmware on a real Seeed XIAO
nRF52840. They assume a SEGGER J-Link attached to a Windows machine and driven
from WSL: the shell scripts run in WSL and call the Windows-side tools
(`nrfutil.exe`, the J-Link GDB server, and the Windows ARM gdb from the nRF
Connect toolchain) through interop. They have no automated tests and were
written for one bench setup, so expect to set a few paths.

## Setup

- Windows: SEGGER J-Link Software, and an nRF Connect SDK toolchain with
  `nrfutil` and its `device` plugin.
- WSL: an nRF Connect SDK v3.2.3 toolchain for building, plus `jq`.
- `_common.sh` holds the shared settings. `NRFUTIL`, `GDB`, `WIN_GDB` and
  `JLINK_DIR` default to the first toolchain or J-Link install found under
  `/mnt/c/ncs/toolchains`, `$HOME/ncs/toolchains` and
  `/mnt/c/Program Files/SEGGER`. Export them before running if yours differ.
- `BUILD_DIR` defaults to `/tmp/fluxbot-build-xiao`, and must point at the
  build of the image which is on the chip, since the scripts read its symbols.
- Scratch files are written under `WIN_ELF_DIR` (default `/mnt/c/Temp/fluxbot`),
  `C:\Temp` and `/tmp`.

Only one program may own the probe at a time. `flash.sh` and `rttlog.sh`
refuse to run whilst a GDB server is up, and the gdb-based scripts need
`gdbserver.sh` running in another terminal.

## Scripts

| Script | What it does |
|---|---|
| `buildenv.sh` | Sourced, not run: sets the toolchain environment for `west build` in WSL |
| `_common.sh` | Shared settings and helpers for the scripts below |
| `flash.sh [--build]` | Programs `zephyr.hex` over SWD with `nrfutil`, erasing only the sectors the image touches so the UF2 bootloader is preserved |
| `gdbserver.sh` | Starts the Windows J-Link GDB server and holds the probe until stopped |
| `debug.sh [--main]` | Interactive gdb session: attach to the running target, or reset and run to `main()` |
| `gdbrun.sh` | Runs a list of gdb commands in batch under a timeout; the other gdb scripts build on it |
| `snapshot.sh` | Halts and prints registers, a backtrace and the fault status registers |
| `faultcatch.sh [seconds]` | Arms the Cortex-M fault vector catch, runs the target and prints a snapshot when a fault fires |
| `decode_fault.py` | Decodes CFSR, HFSR, MMFAR and BFAR values into plain English |
| `clrdbg.sh` | Clears leftover debug state (breakpoints, vector catch) and boots the target clean |
| `watch.sh <symbol> [seconds]` | Hardware data watchpoint: reports who wrote a variable, with a backtrace |
| `timefunc.sh <symbol> [seconds]` | Times a function in CPU-active cycles using the DWT cycle counter |
| `rttlog.sh [--reset] [seconds]` | Captures the RTT log by reading the buffer from target RAM; needs a `debug-rtt.conf` build |
| `rtt.sh` | RTT viewer: over the GDB server's telnet port, or with the standalone J-Link RTT logger |
| `shellcmd.sh "flux ..."` | Sends one command to the bench shell over RTT and prints the reply; needs a `debug-shell.conf` build |
| `periph.sh <op>` | Per-peripheral reads and controls (probe, 5 V rail, SD power, servo) through gdb calls into the running firmware |
| `fluxbot_test.py` | BLE test client (Python, `bleak`; see `requirements.txt`). Legacy: it predates the v4 cycle header |
| `logic/` | Logic-analyser captures and bus checks with a Sipeed SLogic16U3 and `sigrok-cli`; see `logic/README.md` |

Each script carries its usage and caveats in its header comment.

## Tests

Only `logic/` has tests. They run offline, without hardware (from `firmware/`):

```bash
python3 -m pytest tools/logic/tests -v
```
