# Changelog

This file records the releases of the Open Fluxbot firmware. The project was
developed in private before publication, and the public repository starts
with a fresh history, so the versions below carry no tags here. Each earlier
release is therefore summarised in one line. Dates are given where they were
recorded. Entries from 0.19.0 onwards follow
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## 0.23.0 (current)

New-deployment release. The app may start a new data file, so a unit can be
cleared for a fresh deployment without taking the card out.

- BLE: a new write characteristic (0x002E, "New Data File") renames the
  current data file to ARCHnnnn.DAT and starts an empty one. It takes the
  single byte 0xDF on a paired link and answers once the card work is done,
  within 13 s. A scheduled cycle which the connection interrupted is saved to
  the old file as incomplete, cycles held in RAM go there too, the cycle count
  and the last-collected number return to 0, and no alarm is raised.
- BLE: the write is refused while a test cycle, CO2 calibration, download or
  power off is in progress (ATT 0xFE) and when 16 data files are already
  listed (ATT 0x11).
- BLE: Data Files (0x002C) lists archived files as kind 5. They download like
  any other listed file. A file index is valid only until a New Data File
  write, after which the list must be read again.
- Cycles: slots which opened earlier in the same connection get no gap record
  in a new data file.

## 0.22.0

Power-off release. The app may switch a unit off, and a reed swipe brings it
back.

- BLE: a new write characteristic (0x002D, "Power Off") puts the unit into
  System OFF. It takes the single byte 0xF0 on a paired link and answers
  ATT 0xFE while a test cycle or CO2 calibration runs. A download does not
  block it.
- BLE: Disconnect Reason (0x0023) gains code 0x05, sent about 1 s before
  the unit drops the link for a power off.
- Power: after the disconnect the unit saves an interrupted cycle as
  incomplete, writes out the cycles held in RAM (or counts them as dropped
  in the alarm when the card is absent or refused), closes the lid and
  enters System OFF. Slots during the off period are not recorded.
- Power: a unit woken from System OFF by the reed switch now advertises at
  once, so one swipe is enough to connect. This applies to every System OFF
  entry, including the critical-battery one.

## 0.21.0

Data-file identity release. The app needs this version to download, since it
keys stored cycles on the file which wrote them.

- Storage: the data file header moves to format 3 (24 bytes), which adds the
  creating unit's BLE static address and a flag saying whether the creation
  time came from a set RTC. The header layout is now documented in
  `cycle.h`. Cycle records are unchanged and start at offset 24.
- Storage: only a format 3 file written by this unit is appended to. A file
  in the older 16-byte format is left untouched on the card, cycles are held
  in RAM, and the alarm gains bit 3 ("data file refused"). A format 2 file is
  converted once with the bench-shell command `flux sd convert-v3`, which
  keeps the original as `V2BAKnnn.DAT`. A file which another unit wrote is
  renamed aside (see multi-file download below).
- BLE: a new read characteristic (0x002A, "Data File Identity", 25 bytes)
  reports the data file's format, its writer address, creation time and
  device ID hash, with a validity bit for every field which may be absent.
  It answers ATT 0x81 while a swapped card is waiting to be reloaded.
- Storage: cycles held in RAM are written out only to a data file the unit
  accepts. Previously the drain after a card swap, and the one at shutdown,
  could append them to a refused file. A corrupt creation time near the top
  of the 32-bit range in an adopted header no longer makes the next file's
  creation time wrap to zero. Bench shell: `flux sd flush` and
  `flux inject refuse-file on|off`.
- Settings marker: the unit keeps a CRC32 of the settings which define a
  cycle (schedule, chamber geometry, `site_id` and `device_id`) in flash,
  with the start time of the first cycle run under them. 0x002A reports both
  (bits 2 to 4). The marker is not recorded while the unit runs on defaults
  after a failed config load.
- Settings: chamber volume and area become the unit's own, kept in flash
  where they survive a card swap. Chamber Volume (0x001A) and Chamber Area
  (0x001B) are now writable and set the unit's own value; a value outside
  the configured range is refused with ATT 0x13 rather than clamped. The
  `chamber_volume_ml` and `chamber_area_cm2` keys in `config.txt` become a
  fleet default, used only where the unit has no value of its own and
  written back only when the file carried them. 0x002A reports which source
  is in force (byte 24, bit 5), and the settings marker hashes the value in
  force. Bench shell: `flux geom show|set|clear`.
- Multi-file download: a data file written by another unit is kept whole
  as `FRGNnnnn.DAT` and a new file started, with no data-loss alarm (if the
  rename fails the file is refused as before). A new read characteristic
  (0x002C, "Data Files") lists every `.DAT` file on the card with its kind,
  header version, writer, creation time, cycle count once known, size and
  whether it can be downloaded. Cycle Request (0x0008) also takes a 9-byte
  form {u8 index, u32 first, u32 last} which downloads from any listed
  format 3 file, with a 10-byte chunk header carrying the file index and a
  32-bit cycle number, an end marker when a transfer ends without a final
  record and a keep-alive while a file is first scanned. The 4-byte form
  and its 7-byte header are unchanged. Bench shell: `flux sd files`,
  `fcheck`, `copy`, `park` and `unpark`.
- Cycles: a cycle slot which opens during a Bluetooth session is no longer
  lost when the session began in IDLE. When the session ends, the slot
  then running resumes its baseline with BLE gap markers (0x08) for the
  samples missed, or is saved as an all-gap Incomplete record if it is past
  its baseline, as already happened after a session begun mid-cycle. Each
  slot whose whole window passed inside a session, whichever way it began
  (advertising with no connection included), now gets its own all-gap
  Incomplete record, oldest first, up to one day of slots.
- Firmware update over Bluetooth (DFU), as a separate build variant. The
  default image is unchanged (identical configuration and binary). In the
  DFU variant MCUboot is chain-loaded by the Adafruit UF2 bootloader, which
  stays in place as the recovery path: MCUboot sits at 0x27000, slot0 (372
  KB) at 0x33000 and slot1 (368 KB) at 0x90000, and the settings storage at
  0xEC000 does not move, so bonds and settings survive the move onto
  MCUboot. The application adds MCUmgr SMP over BLE behind the passkey bond,
  and MCUboot uses swap-using-move with no serial recovery. Everything for
  the variant lives in `firmware/dfu/`.
- DFU: under MCUboot an updated image is confirmed only once storage, config
  and BLE init have succeeded, so a hang before that ends in a watchdog
  reset and an init failure in System OFF, and either way MCUboot swaps the
  previous image back at the next reset. On the first boot after an update
  the unit enters BLE mode, so the app can reconnect without a reed swipe.
- DFU build: `firmware/tools/build_dfu.sh` builds MCUboot and the
  application (with link-time optimisation) and `firmware/tools/dfu_package.py`
  packages them. It fails when the image comes within 16 KB of the slot limit,
  signs an update image for upload over BLE and a padded, confirmed copy for
  slot0, and merges MCUboot and that copy into one first-install UF2, which
  moves a unit onto MCUboot (or recovers one) by drag-drop and writes nothing
  at the settings storage or above. The script refuses to sign unless
  `FLUXBOT_SIGNING_KEY` names a key or `--dev-key` is given, and images
  signed with the published development key are named
  `fluxbot-<ver>-devkey-*`.

## 0.20.0

Lid, timing, storage and calibration-record release. The app needs this
version for the CO2 calibration record.

- Servo: the open and closed defaults are swapped to suit the servo as
  mounted in the pod (open 2400 µs, closed 500 µs). A lid move from a
  position inferred from the hall sensor allows the full travel time.
- Timing: the burst starts when the lid finishes closing, and resume after
  a BLE session treats a cycle whose burst has begun as in its burst window.
  The IDLE wait no longer waits a day too long between 00:00 UTC and the
  offset minute when a cycle offset is set.
- BLE: advert format 2 carries the full firmware version in three new bytes
  (the packed version byte stays for older parsers). The `coded_s2` PHY
  option was removed, since it advertised exactly like `coded_s8`; a
  config.txt holding it resets to `coded_s8`.
- CO2 calibration record: every background calibration or factory restore
  stores its time, kind, result, CO2 before and after, BME280 pressure and
  temperature and the firmware version, readable on a new characteristic
  (0x002B), and appends one line to `CALLOG.CSV` on the card.
- Storage: a config.txt read error no longer writes defaults back; an index
  scan error leaves the index unbuilt for the IDLE retry; a header read error
  no longer sets the data file aside; the torn-tail repair truncates and is
  armed only behind a record which passes its CRC; a failed sync, close or
  read-back keeps the record in RAM; the previous cycle record is read back
  at the next write, after the card has been powered off.
- BLE robustness: a transfer start waits for an aborted transfer to finish,
  the GAP name follows a device ID write, and a missing disconnect is asked
  for again.
- Production builds reset on a fatal error.
- Debug builds only: bench-shell one-shot fault injects for storage read
  errors and a failed read-back.

## 0.19.0

Data-integrity and reliability release, and the first published version.

- The XIAO nRF52840 with the Senseair Sunrise on I2C is the only build
  target. The ProMicro nRF52840 target and the Senseair S8 UART driver were
  removed.
- Storage: a data file which the device has seen before is never truncated
  or silently replaced, and a torn record at the end of the file is repaired
  on the next write.
- BLE: a sticky data-loss alarm characteristic (0x0029), which is also
  advertised in the manufacturer data.
- CO2: background calibration and factory restore for the Sunrise, with ABC
  kept off.
- SD card bring-up fix (the board's default UART owned the SD chip-select
  pin).
- The default board overlay is the `fluxbot_dev` rev 1.0 PCB (servo D0, reed
  D1, 5 V enable D2, hall and battery ADC D3/AIN5). The overlay for the
  retired pcba boards was removed.
- Battery voltage uses the 330 kΩ bottom resistor fitted on the rev 1.0
  board (it assumed 332 kΩ, so it read about 0.45 % low).
- Debug builds only: an RTT bench shell with per-peripheral `flux` commands.

## Earlier releases

| Version | Date | Main change |
|---|---|---|
| 0.18.1 | 2026-05-23 | Instant lid moves reach their target (servo settle time scales with the pulse change) |
| 0.18.0 | 2026-05-23 | Live-reading stream notifies reset the BLE idle timer |
| 0.17.1 | 2026-05-22 | The storage-compromised flag reflects the current state and clears on recovery |
| 0.17.0 | 2026-05-20 | Live Readings Stream characteristic (0x0027), a periodic notify of the live reading |
| 0.16.7 | | Cycle binary format v4: 13-byte header, burst-end battery field removed |
| 0.16.6 | | Critical-battery shutdown gate fix |
| 0.16.3 | 2026-04-26 | Resume and recovery logic after a BLE session refactored |
| 0.16.2 | 2026-04-26 | `main.c` split: gap backfill, config validation and lid moves moved to their modules |
| 0.16.1 | 2026-04-26 | Mid-baseline critical-battery shutdown now fires |
| 0.16.0 | 2026-04-26 | Battery voltage stored per cycle; cycle binary format v3 |
| 0.15.8 | 2026-04-24 | Live reading carries per-sensor error flags (payload 12 to 13 bytes) |
| 0.15.7.1 | 2026-04-21 | Servo position seeded from the hall sensor before every lid move; BME280 soft-fail |
| 0.15.7 | 2026-04-20 | Watchdog installed at boot, cycle index rebuilt at boot, reset-gap sample flag, hall settle polling |
| 0.15.6 | | Battery ADC on the ProMicro prototype and 3S battery thresholds |
| 0.15.5 | 2026-04-19 | Duplicate partial cycles after a failed lid close fixed; reset reason logged at boot |
| 0.15.4 | | GATT caching and Service Changed indication |
| 0.15.3 | | Lid State characteristic supports read as well as notify |
| 0.15.2 | | Servo position initialisation at boot fixed |
| 0.15.1 | | Servo calibration moves use smooth movement |
| 0.15.0 | | Lid State characteristic (0x0024), per-sample lid checks, lid opened at boot |
| 0.14.0 | 2026-04-13 | Bondable BLE pairing, non-blocking CO2 warm-up in BLE mode, GATT activity resets the idle timer |
| 0.13.1 | 2026-04-08 | A wrong passkey now disconnects instead of jamming the BLE stack |
| 0.13.0 | 2026-04-06 | Disconnect Reason characteristic (0x0023) |
| 0.12.3 | 2026-04-05 | Test cycle uses the hall-verified lid close |
| 0.12.2 | 2026-04-05 | Cycle index offset fix for newly written cycles |
| 0.12.1 | 2026-04-03 | BLE data transfer reliability: notify attribute offset, dedicated transfer workqueue, TX retry |
| 0.12.0 | 2026-03-29 | Event-driven sampling, with BLE interruption during a cycle and clock-based resume |
| 0.11.4 | 2026-03-29 | Reed-switch disconnect deferred to a workqueue; diagnostic logging |
| 0.11.3 | 2026-03-28 | BLE connection reliability: advertising starts before sensor init |
| 0.11.2 | 2026-03-28 | Read-only characteristics for the saved servo positions |
| 0.11.1 | 2026-03-28 | Reed switch forces a BLE disconnect |
| 0.11.0 | 2026-03-23 | Hardening for field testing: Device Information Service, per-field config validation, corrupt-config recovery |
| 0.10.7 | 2026-03-23 | System ON state machine replaces the System OFF design; RTC used for wall-clock time only (DS1307 or DS3231) |
| 0.10.6 | 2026-03-21 | Status LED in BLE mode; USB power enters BLE mode |
| 0.10.5 | 2026-03-21 | BLE mode fixes: spurious wake and live readings |
| 0.10.4 | 2026-03-20 | Reed switch wake from System OFF fixed |
| 0.10.3 | 2026-03-20 | Advertising mode byte and status flags reflect the device state |
| 0.10.2 | 2026-03-20 | Chamber volume and area, CO2 calibrate, last cycle status and device time characteristics |
| 0.10.1 | 2026-03-17 | Hardware bring-up fixes |
| 0.10.0 | 2026-03-17 | BLE data transfer: 247-byte MTU, cycle index, test cycle, live sample streaming |
| 0.9.1 | 2026-03-15 | Config loaded through the storage thread; watchdog timeout raised to 5 minutes |
| 0.9.0 | 2026-03-15 | Full measurement state machine with lid control and hall verification |
| 0.8.4 | 2026-03-15 | CO2 sensor power gating |
| 0.8.3 | 2026-03-14 | All SD access owned by the storage module |
| 0.8.2 | 2026-03-14 | Reed switch interrupt and wake sources |
| 0.8.1 | 2026-03-14 | Power management module, watchdog and battery ADC |
| 0.7.0 | 2026-03-14 | Sensor sampling engine with baseline and burst phases |
| 0.6.1 | 2026-03-13 | Storage thread, cycle serialisation with CRC32, `config.txt` load and save |
| 0.6.0 | 2026-03-13 | SD card over SPI with a FAT filesystem |
| 0.5.1 | 2026-03-13 | CO2 background calibration (Senseair S8) |
| 0.5.0 | 2026-03-13 | Senseair S8 CO2 driver and the CO2 sensor abstraction layer |
| 0.4.1 | 2026-03-13 | I2C fix (TWIM) for the BME280 and DS3231 |
| 0.4.0 | 2026-03-11 | DS3231 RTC, BME280 and the cycle data structure |
| 0.3.3 | 2026-03-10 | Servo goes limp when hold is disabled |
| 0.3.2 | 2026-03-10 | Servo controlled over BLE only |
| 0.3.1 | 2026-03-10 | Servo default positions calibrated |
| 0.3.0 | 2026-03-10 | Servo PWM control |
| 0.2.2 | 2026-03-10 | Characteristic descriptions, authenticated writes, UUID reference files |
| 0.2.1 | 2026-03-10 | Coded PHY required; extended advertising fixes |
| 0.2.0 | 2026-03-10 | BLE peripheral with Coded PHY, passkey pairing and the GATT service |
| 0.1.0 | 2026-03-09 | Zephyr project skeleton |
