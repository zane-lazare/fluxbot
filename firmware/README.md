# Open Fluxbot firmware

The firmware is a Zephyr RTOS application in C for the Seeed XIAO nRF52840,
built with the nRF Connect SDK v3.2.3. The current version is 0.23.0
(`VERSION`), and `CHANGELOG.md` lists the releases. The XIAO nRF52840 with the
Senseair Sunrise CO2 sensor on I2C is the only supported target.

## Building

All build commands run from this directory, inside an nRF Connect SDK v3.2.3
environment: the SDK sources plus Nordic's v3.2.3 toolchain. If you don't have the
sources, `west.yml` fetches the parts which the firmware uses. Run this from the
folder which holds your clone of this repository (here named `fluxbot`):

```bash
west init -l --mf firmware/west.yml fluxbot
west update --narrow -o=--depth=1
```

```bash
# Build for the XIAO nRF52840
west build -b xiao_ble/nrf52840 --no-sysbuild

# Rebuild from clean
west build -b xiao_ble/nrf52840 --no-sysbuild -p
```

Optional fragments are layered on top of `prj.conf`:

| Fragment | Purpose | Added to the build command |
|---|---|---|
| `debug-rtt.conf` | Logs over SEGGER RTT, assertions and debug optimisation | `-- -DEXTRA_CONF_FILE=debug-rtt.conf` |
| `debug-shell.conf` | Bench shell (`flux ...` commands) over RTT; needs `debug-rtt.conf` | `-- -DEXTRA_CONF_FILE="debug-rtt.conf;debug-shell.conf"` |
| `prj-provisioner.conf` | One-time Sunrise I2C address change (0x68 to 0x6A); never for production | `-- -DEXTRA_CONF_FILE=prj-provisioner.conf` |

There are no automated firmware tests. Verification is done on hardware, using
the serial log (USB CDC) or the RTT log. The scripts in `tools/` cover
J-Link flashing, debugging and log capture (see `tools/README.md`).

## Building for over-the-air updates (DFU)

The default build above has no bootloader for updates over BLE. The DFU build
adds MCUboot, which the XIAO's own UF2 bootloader starts, and signs the image
which the app uploads. Set `FLUXBOT_SIGNING_KEY`, then run the script from this
directory:

```bash
DFU_OUT=/tmp/fluxbot-dfu tools/build_dfu.sh
```

It builds MCUboot and the application with the flash layout in
`dfu/chainload.overlay` and writes these files to `DFU_OUT`:

| File | Use |
|---|---|
| `fluxbot-<version>-first-install.uf2` | MCUboot and the firmware together. Copy it to the UF2 drive once, to move a unit onto MCUboot or to recover it |
| `fluxbot-<version>-first-install.hex` | The same content, for flashing with a J-Link |
| `fluxbot-<version>-update.bin` | The signed update, uploaded over BLE from the app. The unit must already run MCUboot |

Both routes keep the settings and Bluetooth bonds stored in flash. Flashing a
default build onto a unit with MCUboot overwrites MCUboot; the first-install
file puts it back. A unit accepts only updates signed with the key its MCUboot
was built for.

## Board overlays

Pin assignments live in `boards/`. Check the pin map in the overlay against
your own board before flashing.

- `xiao_ble_nrf52840.overlay` is picked up automatically for the
  `xiao_ble/nrf52840` board and matches the `fluxbot_dev` rev 1.0 PCB:
  servo D0, reed switch D1, 5 V enable D2, hall sensor and battery ADC D3
  (AIN5), I2C on D4/D5, SD card power on D6 (a P-FET, declared active-low) and
  the SD card on SPI (CS D7, SCK D8, MISO D9, MOSI D10).

## How the firmware runs

The device stays in System ON after boot. A `while(1)` state machine in
`main.c` dispatches to state handlers (IDLE, BASELINE, BURST, SAVE, BLE mode
and SHUTDOWN), with timing from `k_event_wait()` timeouts and no RTC alarm
interrupts. Cycles are aligned to the wall clock using `wake_interval_min` and
`cycle_offset_min`. A reed-switch swipe enters BLE mode, including during a
measurement cycle.

| Module | Responsibility |
|---|---|
| `main.c` | State machine, resume logic, config-change callback |
| `sensors.c` | CO2 and BME280 sampling, presence flags, live read |
| `co2_sunrise.c` | Senseair Sunrise I2C driver (the only CO2 backend) |
| `storage.c` | SD card I/O thread, RAM ring buffer, cycle index, config persistence |
| `cycle.c` | Binary cycle serialisation with CRC32, gap backfill, resume calculations |
| `servo.c` | PWM lid control with hall-sensor verification (three attempts) |
| `power.c` | Battery ADC, watchdog, reed-switch wake |
| `rtc.c` | RTC I2C driver (DS3231 or DS1307) |
| `config.c` | Load and save of `config.txt` on the SD card, per-field validation, defaults |
| `alarm.c` | Sticky data-loss alarm and data-file marker in the settings store |
| `ble_service.c` | GATT service, passkey pairing, live stream |
| `ble_advertising.c` | Extended advertising, Coded PHY, manufacturer data |
| `ble_transfer.c` | Chunked cycle download on its own workqueue |
| `test_cycle.c` | Short diagnostic cycle |
| `bench_shell.c` | `flux ...` shell and fault injection (`debug-shell.conf` builds only) |

The BLE UUIDs are listed in `../dev/fluxbot-uuids.json`, and the on-disk and
transfer cycle format is documented in `include/cycle.h`.

## Hardware gotchas

- **Shared pin for the hall sensor and battery ADC (D3, P0.29/AIN5 in the
  default overlay).** Battery readings are valid only when the lid is open, so
  the hall state is checked before an ADC read. The hall pull-up is applied in
  code (`power.c`) and dropped around battery ADC reads; do not add
  `GPIO_PULL_UP` to `hall-gpios`.
- **Sunrise I2C address.** The factory default (0x68) collides with the RTC.
  Each module is therefore provisioned once to 0x6A on the bench, using the
  `prj-provisioner.conf` build.
- **CO2 readiness.** In BLE mode the CO2 init is deferred until after
  connection. Samples taken before init completes, reading exactly 0 ppm,
  reading over 10,000 ppm or with a nonzero ErrorStatus are flagged
  `SAMPLE_FLAG_RANGE_ERROR`.
- **Watchdog.** It is installed at boot with a budget of
  `wake_interval_min x 60 + 300` seconds and cannot be stopped once started.
  It is fed per sample, per storage operation, and at least every 60 s in the
  BLE advertising and connected loops.
- **Config loading.** `config.txt` is read from the SD card at boot only,
  validated and clamped to safe ranges. Config changes over BLE are validated,
  clamped and saved immediately. A corrupt config is backed up as
  `config.txt.bak` and the defaults are restored.
- **RTC.** The firmware works with both the DS3231 and the DS1307, since only
  the wall-clock time registers are used.
- **UART0 is disabled in the overlay.** The XIAO board default puts `uart0` on
  D6 and D7, and its pinctrl then owns those pads, which blocks the SD power
  enable (D6) and the SD chip-select (D7). The console runs on USB CDC.
- **BLE notifications.** The CCC callback for Cycle Data must locate the value
  attribute with `attr - 2` (a user-description descriptor sits between), and
  cycle transfer runs on a dedicated workqueue. Breaking either rule produces
  silent notify failures.
- **Default passkey and name.** The compiled defaults are the BLE passkey
  `123456` (`include/config.h`) and the device name `FLUX-001` (`prj.conf`).
  These are defaults and not secrets; set your own `ble_passkey` and
  `device_id` in `config.txt` before deployment.
