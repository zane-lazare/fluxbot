# Fluxbot App — Changelog

## v0.17.0 (2026-12-13)

- Device tools: a new "Start a new data file" card clears a unit for a fresh deployment without taking the card out
  (shown on firmware 0.23.0 or later). The unit keeps its current file on the card as an archive (ARCHnnnn.DAT),
  starts an empty file and counts cycles from 1 again. A cycle in progress is saved as incomplete in the archive. A
  confirm dialog first gives the number of cycles not yet downloaded, with a "Download first" choice, and how many of
  the file's cycles the phone holds. Cycles already in the app stay, and the archive can still be downloaded from the
  download screen; archives are removed on a computer. When the unit gives no clear answer the app checks which file
  it now has, and says so when the new file could not be confirmed.
- App updates: at most once a day, when the phone is online, the app asks GitHub for the latest app release. A newer
  version shows a notice on the Scan screen with Download and Dismiss, and a line in Settings. Dismissing it hides the
  notice for that version only. The app sends nothing about the user or the units, and gives no error when offline.

## v0.16.0 — First Public Release (2026-12-13)

- Device tools: a new "Switch off" card powers the unit off from the app (firmware 0.22.0 or later). The unit closes
  its lid and stays off until a magnet is swiped over the reed switch. A confirm dialog first gives the number of
  cycles not yet downloaded, with a "Download first" choice, and warns when a cycle's baseline is in progress, since
  that cycle is lost. The device screen then shows "Unit switched off" instead of "Disconnected", and the app makes
  no reconnect attempts. A unit busy with a test cycle or a calibration refuses the command, and older firmware gets
  a plain message.
- Device screen, measurement cycle: the amber warning box is gone. Instead the countdown line under the status turns
  amber 7 minutes before the lid closes ("Lid closes at 14:50. Disconnect now to keep this cycle's flux."). The unit
  does not sample while connected; a disconnect before lid close keeps the cycle's flux, with the missed baseline
  readings marked as gaps, and after it the cycle is saved without flux. So the warning keys on lid close (the slot
  start plus the baseline), not on the slot start, which on the default 50-minute baseline warned about 55 minutes
  early. During the baseline the status line says "Chamber open. Baseline paused while connected." over "Lid closes at
  14:50", instead of "Awaiting schedule" over "Measurement cycle due now"; after lid close the line says "This cycle is
  missed while connected." The download screen's note keys on lid close the same way and is not shown after it.
- Device screen: the card no longer repeats battery and firmware under the status line, the Device info heading no
  longer repeats the pending count, and the Last calibrated row is removed (calibration details stay on the CO2
  calibration screen). The Connect button before connecting is centred under the unit's address.
- Scan screen: "N devices found" counts only the units heard in the scan and the connected unit, not saved units
  listed from earlier sessions; a scan which hears nothing says "No devices in range" above the saved units.
- Reading tiles (live readings, cycle chart) are all the same height: a tile without a unit, such as Lid, keeps an
  empty unit line.

- Back on the device screen after a save on the Configure screen, Device info shows the saved device ID, site ID and
  schedule. The values come from the Configure screen's own read-back after the save, so returning costs no extra
  Bluetooth reads; before, the device screen kept the values it read at connect (e.g. site UNKNOWN after the site
  was set).
- Site ID and device ID fields (Configure screen, Deployment screen) no longer repeat letters on Android keyboards
  with predictive text (seen on a Samsung keyboard). The field keeps what the keyboard types, with capitals and no
  suggestions requested from the keyboard, and the site ID is upper-cased when it is checked and saved instead of
  being rewritten on every key press.
- The launcher icon is the app's robot mark (white, with the orange antenna beacon) on the app's slate blue, in place
  of React Native's placeholder: an adaptive icon for Android 8 and later, with a monochrome layer for themed icons
  on Android 13 and later, and PNG icons for older versions.
- The default chamber (Settings, and the "App default" offered on the Deployment screen) is 103.6 mm inner diameter
  by 125 mm height (84.3 cm², 1053.71 mL) instead of unset: a 110 mm PVC collar (about 103.6 mm inside) with 100 mm
  of pipe below the adapter plate, plus about 222 mL of chamber gas above the pipe end, which adds about 25 mm of
  equivalent height. A chamber already saved in Settings is kept. The Settings chamber fields now take decimals
  (they cut 103.6 down to 103 before).
- A short walkthrough opens on first launch: eight swipeable pages with screenshots and a line or two each (setting
  up the unit, connecting, the device page, downloading and browsing, the cycle chart and chamber geometry, trends,
  firmware updates), with Next, Skip, Done and page dots. It is shown once, and also once to installs updating from
  an earlier version; Settings, Help, Show walkthrough opens it again. It touches no Bluetooth or stored data.

## v0.15.0 (2026-12-07)

- Firmware update over Bluetooth (Device tools, Firmware update; needs firmware with MCUboot and the MCUmgr update
  service). The user chooses the signed update image (.bin) from the phone's files; the app refuses a file which is
  not an MCUboot-signed image, does not fit the unit, is older than the firmware this app can connect to, or is the
  version the unit already runs, and says when it is an older one. The upload runs over the existing connection (the
  unit advertises on long-range Coded PHY, which a fresh update connection could not find), with progress, Cancel,
  and a stop after 60 s without progress. The screen holds the live readings stream for the upload, whose
  notifications keep the unit's Bluetooth idle timer from ending the session (update traffic does not count), so the
  upload is safe with the screen opened on its own. Before the update it warns, without blocking, when a measurement
  cycle is under way (the restart loses it) or the battery is below the app's low-battery threshold, on the screen and
  in the confirmation. The image is sent for a test boot: the unit restarts to install it, keeps
  it once it has started properly and otherwise goes back to its previous firmware. Once the image is marked for the
  test boot, Cancel is gone and a failure says the update installs at the unit's next restart, since stopping no
  longer keeps the running firmware. The app then looks for the unit for 90 s and reports the version it runs
  (updated, not kept, or not seen); not seen says the unit may have kept its old firmware or still be restarting,
  and to swipe the magnet over the reed switch and connect again to read the version. Back on the device screen
  after the version read, the screen takes over the connection the app reconnected (connected view and live readings
  back), so the user disconnects as usual and the unit returns to its schedule. The restart at
  the end is not treated as a lost connection, so no reconnect loop or "Disconnected" alert interrupts the update.
  Uses Nordic's mcumgr-android library through a small native module (no Expo).

- The device screen shows when the unit's next measurement cycle starts ("Next cycle in 12 min", a clock time when
  it is more than 90 min away, "Measurement cycle due now" while one is due), from the unit's own clock and
  schedule. From 5 min before a cycle, and while one is due, a banner with a Disconnect button warns that staying
  connected costs part or all of it; the banner can be dismissed for that cycle. Nothing is shown when the unit's
  clock or schedule could not be read or its clock was never set. The download screen shows the same line under the
  range, and a download started with a cycle under 5 min away or due says so under its progress.
- The device screen's Wake interval follows a schedule saved on the Configure screen without a reconnect.
- Downloads from any data file on the unit's card (needs firmware with the Data Files characteristic 0x002C;
  older firmware is told to update). The download screen lists the card's files (the current `fluxbot.dat`,
  set-aside `LOSTnnnn.DAT`, another unit's `FRGNnnnn.DAT`, the pre-conversion `V2BAKnnn.DAT` copy) with their
  writer, created date and cycle count, or why one cannot be downloaded. A file is chosen first, then its range:
  the current file's range starts after the unit's collected pointer, any other file's after the cycles the app
  already holds from it, and a file whose count is not known yet downloads to its end with End left blank. The
  app finds the file by its identity at the start and on every resume, asks with the 9-byte cycle request and
  reads chunk header v2 (32-bit cycle numbers and the file in every chunk), and ends a transfer on the unit's
  end marker instead of waiting out the 30 s timeout.
- Another unit's cycles are stored under that unit (a device row named by its address, kept off the Scan list
  until the unit is seen), with no deployment and so no flux until they are assigned; the summary says so. The
  "written by another unit" refusal is gone.
- After a set-aside file's download the app acknowledges the data-loss alarm only when the alarm holds nothing
  else and every set-aside file on the card is held whole (cycles 1 to its count, all CRC-valid); otherwise the
  summary names the files still on the card and the alarm keeps its manual Acknowledge.
- The Chamber and labels range picks the data file first when a unit's stored cycles span several files (cycle
  numbers restart in each), and names the file in the preview and the confirmation.
- A connect which never completes no longer leaves the app unable to reach the unit until it is restarted. The
  connect now gives up after 20 s ("Could not reach the unit within 20 seconds. Swipe the magnet to wake it and
  try again.") and at once when the phone's Bluetooth turns off, through the usual "Connection Failed" alert (or
  the next reconnect attempt), so the next connect starts afresh.
- A link lost during a download no longer ends it as "Chunk timeout (30s)" while the reconnect is still running.
  The chunk timer waits for the reconnect: on success the download resumes, and when every attempt fails the
  cycles received so far are kept as a partial save.

- The app id is now `org.openfluxbot.app` (debug builds `org.openfluxbot.app.debug`), ready for the first
  published APK. Android treats it as a new app: it installs beside the old `com.fluxbotapp` app, starts with
  an empty database, and the old app's stored cycles stay in the old app (export them from there first).
- The launcher label is now "Fluxbot" (it was "FluxbotApp").
- Exports label each cycle with the device and site IDs it was downloaded under, not the unit's current IDs, so a
  unit renamed after a move no longer exports its earlier cycles under the new name.
- Release builds are signed with the project's release key when it is present, and `scripts/build-release-apk.sh`
  builds `Fluxbot.apk` for publishing.
- Release builds are shrunk with R8 (code shrinking and obfuscation), which was off.
- Flux is corrected for water-vapour dilution: soil evaporation humidifies the closed chamber, which dilutes CO2
  and made flux read low (about 6 % for a 60 ppm rise while humidity climbs 60 → 90 %). Flux now comes from dry
  CO2 (each sample's water fraction from its temperature, humidity and pressure) and moles of dry air. Stored flux
  is recomputed when the app updates. CO2 ppm, slope and R² stay raw, in the app and in the CSV. CycleChart shows
  the factor as "H₂O dilution" beside "Pressure corr.".
- CO2 calibration record (needs firmware with the Last Calibration characteristic 0x002B; older firmware shows
  "Unknown"). The device screen and the CO2 calibration screen show a "Last calibrated" line (date and outcome, or
  "Never"), read after connect and again once a calibration or factory restore finishes. The app keeps every
  calibration it reads in a new `calibrations` table (time, kind, result, CO2 before and after, BME280 pressure and
  temperature, firmware version), and CSV exports list the exported devices' calibrations as `# CO2 calibration`
  lines in the header.
- The scan card shows the right firmware version: firmware with advert format 2 sends the full version (e.g. "FW
  0.20.0"), and older firmware's packed byte is read as 0.x, so v0.19 shows "FW 0.19" where it showed "FW 1.3".
- A CRC-invalid cycle no longer gets a flux: a chunk lost in transit leaves zero-filled samples which passed the
  trust filters and gave a flux near 0 with a high R². Its flux, slope and R² stay blank in the list and trend,
  CycleChart says "No flux: CRC invalid", every one of its samples exports with `valid` false, and the flux already
  stored for such cycles is cleared when the app updates.
- A cycle which is corrupt on the card no longer blocks the download pointer: when a CRC-invalid cycle arrives
  byte for byte as the CRC-invalid copy already stored, the damage is on the card, so it is kept as CRC invalid and
  skipped, and the summary says so.
- The download summary counts only the cycles actually saved, adds "N not saved" in red when a save failed, and
  says "Device pointer not updated" when the device's collected pointer could not be read or written (the next sync
  then offers the same cycles again). The app's own copy of the pointer no longer moves when the device's did not.
- Configure checks the baseline and burst durations: whole minutes from 1 to 720, so a blank, zero, over-720 or
  part-numeric value shows an error and Save stays disabled (the device used to turn a blank into 1 minute without
  saying so).
- Configure has an "Idle timeout" field (seconds, 0 = never, else 60 to 3600) for how long the device keeps an idle
  Bluetooth link before it disconnects; it could only be set in config.txt before.
- The servo Save buttons show the position the device actually saved, read back after the save, and say so when it
  differs from the screen. A save is refused while the servo is still moving or before the device has confirmed any
  position.
- The trend charts leave out test cycles and lid-drifted cycles, and count them in the "excluded (flagged or test)"
  caption. The Δ stat turns amber at 10 % of the mean for flux and slope and at 0.05 for R².
- Firmware 0.20.0 messages: a setting which the device accepted but could not write to its SD card now says "Save
  failed on the card" (Configure, servo saves and servo settings), distinct from a rejected value and from a device
  running on defaults; a fresh-air calibration refused because the lid reads closed says to open the lid. The Last
  Calibration record is read from firmware 0.20.0 on. A setting saved to a unit with no card in it also says "Save
  failed on the card", not "BLE write … timeout after 6000ms": writes which the unit saves to its card now wait up
  to 15 s, past the unit's own 10 s limit for the save, while every other Bluetooth operation keeps its 6 s limit.
- Needs firmware 0.21.0 or later: the app refuses to connect to older firmware ("Firmware X is too old. Update to
  v0.21.0+."). Before every download and test-cycle download the app reads the unit's data-file identity
  (characteristic 0x002A: which unit wrote the file on the card and when the file was made), and stores each cycle
  under that file, so when a new file restarts the cycle numbers its cycles are kept beside the old file's, never
  over them. A download is refused, with nothing written, when the unit has no data file, when the file needs
  conversion (written by older firmware), when another unit wrote it (the message names that unit), when the
  identity cannot be read, or when a resumed download finds the unit now serving a different file. Firmware which
  notices a card swapped during the session refuses saves, downloads and the identity read until it reloads; the
  app then says "The SD card was changed" and asks to reconnect in a minute.
- The app's stored cycles are cleared when it updates, since they were not keyed on their data file: download them
  again from the unit by typing the range 1 to N once on the download screen (the unit still counts them as
  collected, so the default range is empty). Deployments, their change log and calibrations are kept.
- The data-loss banner has a new reason: the unit refused the data file on its card (it needs conversion, or
  another unit wrote it), holding up to five cycles in memory until the card is converted or replaced.
- CSV exports gain eight columns after `ext_flags`: `file_writer`, `file_created_unix`, `file_created_rtc_set`,
  `file_device_id_hash`, `settings_hash`, `settings_since_unix`, `settings_since_rtc_set` and `geometry_source`. A
  field the unit did not report is an empty cell, never 0.
- Chamber geometry belongs to a deployment (one period of a unit's life, with its device and site IDs): each cycle
  stores the geometry its flux was computed with, so the cycle list, Trend and CycleChart always agree (CycleChart
  no longer recomputes flux with today's geometry). When the app updates, every unit gets one deployment from its
  first cycle with the geometry its flux already uses. A unit's first download starts a deployment with geometry not
  set; its flux stays blank, and the download summary says so, until the geometry is set for the unit.
- The device screen has a Chamber row (the current deployment's geometry, or "Not set" in amber) which opens a
  "Chamber and labels" screen. There one action corrects a range of a unit's stored cycles (from cycle N to cycle M,
  or onwards including later downloads): set the chamber geometry by inner diameter and height, with flux
  recomputed and a preview of the first and last cycle's flux before and after, or set the device and site IDs the
  cycles export under. Suggestions are the card's geometry (when it is not the firmware default, marked unverified)
  and the app default; neither is applied without the user. Every change is logged on that screen. The Settings
  chamber section is now "Default chamber for new devices" and only feeds that suggestion.
- Debug builds: `fluxbot://` deep links to every screen, a Dev GATT screen for raw characteristic
  read/write/notify from adb, `header-back` and `device-row-cached-<mac>` testIDs (bench automation).
- Native version numbers follow `package.json` (Android `versionName` / iOS `MARKETING_VERSION` equal to it, build code major×10000 + minor×100 + patch); they were still the template's 1.0 / 1.
- The `husky` dependency is removed; the commit and push checks are now the repository's shared git hooks.

## v0.14.0 — Data-Loss Alarm (2026-10-17)

### Added
- **Data-loss alarm** (needs firmware with the Alarm characteristic 0x0029). The scan list shows a red "Data loss" badge when a device advertises a latched alarm. The device screen shows a banner with the start date, the reason (data file missing or damaged, cycles not saved, SD card errors) and how many cycles never reached the card, plus an **Acknowledge** button that clears the alarm on the device after a confirmation. The alarm survives device resets and stays until it is acknowledged. Older firmware never shows it.

## v0.13.0 — Pressure-Corrected Flux & Session Lifecycle (2026-09-27)

### Added
- Scan list and status screens show a "Defaults" badge for a device whose SD config never loaded (mode 0x05); it's running on RAM defaults until its card is readable again.
- Config screen notes that a schedule change starts with the next measurement cycle, not the one already in progress, after a save that changed a schedule field.
- **Restore Factory Calibration** on the CO₂ calibration screen, behind a confirmation — the way back from a bad field calibration (needs firmware v0.19.0).

### Fixed
- Flux now applies the Sunrise 1.58 %/kPa pressure correction; migration 8 recomputes every stored cycle. Non-sea-level sites read higher than before — ~18 % at 1000 m.
- The background disconnect now waits for a running test cycle or CO₂ calibration to finish, and it also cancels a pending auto-reconnect instead of leaving the loop to reconnect in the background.
- The live stream is no longer left dead after re-entering a device while a connect was still in progress; the connect starts it once pairing is done.

### Changed
- Live readings stream runs only while DeviceDetail (or a screen above it) is open; leaving to Scan lets the device idle out and resume its schedule. The app disconnects 15 s after going to the background unless a connect or download is in progress.
- Config save explains a 0x03 rejection: a device on defaults refuses every config write until its SD card is readable again, and the alert now says so instead of showing the raw GATT error.
- **CO₂ calibration reports the real result.** The screen waits for the device's confirmation (up to 60 s) and says whether the sensor confirmed the calibration or restore, reported a failure, timed out, was busy with a test cycle, or runs firmware that cannot calibrate. A genuine link failure now says "Could not reach the device. Check the connection and try again."

## v0.12.1 — Deep-Review Fix Batch (2026-07-11)

Closes all 13 open app findings from the 2026-07-10 deep review. No new features, no schema migrations, no firmware changes required.

### Fixed
- **Two-device contamination** — connecting to device B while device A's session existed left B rendering A's live readings, B without a stream (so firmware idle-disconnected it), and A pinned in BLE mode blocking its sampling schedule. `connect()` to a different device now tears down the old session first: reconnect loop cancelled, per-session listeners removed, live stream unsubscribed, old peripheral disconnected. The live-stream handle is keyed by device, so B's disconnect stops B's stream, not A's.
- **Uncancellable reconnect** — pressing Disconnect during reconnect backoff was silently undone by the next retry. The reconnect loop now re-checks before each attempt whether the user disconnected or switched devices, and exits; a link established by an already-abandoned attempt is dropped. Cancellation emits a terminal state so no screen waits on "Reconnecting…" forever.
- **CRC-invalid re-download overwriting good data** — a gapped re-download of an already-stored cycle silently replaced the CRC-valid copy (and its samples) with zero-filled garbage that then got a garbage flux. The database now keeps the stored CRC-valid row when the incoming copy fails CRC; kept cycles are reported in the transfer summary and excluded from the flux recompute. New corrupt cycles with no stored copy are still stored.
- **`lastCollected` rewind on a read blip** — the no-rewind guard read the device pointer through a safe read that returned 0 on any failure, so one 6 s BLE blip during finalize rewound the pointer and forced a full re-download on the next sync. Safe reads now return `null` on failure or short read; a failed guard read skips both the device write and the local DB update.
- **Cancel silently overridden** — cancelling a download during a reconnect no longer restarts it when the reconnect succeeds. `resume()` is a no-op once cancelled or finalized; the download screen drops its transfer manager and reconnect handler on cancel and on unmount, so back-out means cancel and the next sync resumes from `lastCollected`.
- **Schedule can never shrink in one save** — the firmware validates config invariants per-write, so writing `wake_interval_min` before the durations rejected every shrinking save, and the rejection resync then wiped the user's edits. Schedule writes are now ordered so every intermediate state is firmware-valid (shrinking fields first, wake between, growing fields last); a rejected write keeps the edits in the form, names the rejected field, and resyncs only the device-state baseline.
- **Export count lied after a filter change** — a selection made under one filter survived filter changes, so "Export 50" could silently write 12 rows. Any filter change (date pill, custom range, site, device) now clears the selection and exits select mode.
- **Transfers ran headless after back-navigation** — DataDownload and TestCycle kept their manager, subscription, and poll loop running against a dead screen, and re-entering stacked a second cycle-data listener parsing the same stream. Both screens now stop their work on unmount; `subscribeCycleData` replaces its previous listener instead of stacking; TestCycle gets a completion watchdog (expected test duration + 30 s) that flips to an error state instead of waiting forever on the final burst notification.
- **TrendChart invisible in light mode** — overlay traces were hardcoded `rgba(255,255,255,0.13)` and the axis/frame greys bypassed the theme. TrendChart now uses the theme tokens role-for-role with SampleChart; traces are the ink token at 0.13 alpha, visible on both themes.
- **Safe-read zero poisoning** — failed BLE reads returned 0/`''` and screens rendered the zeros as data: a zero-filled config form, a ~1.7-billion-second clock drift, a 1970 device time on SyncTime, "Download (0)" making every range invalid. Safe reads return `null`, `readConfig` returns `null` on any failed field, and every affected screen renders "Couldn't read from the device" with a Retry button (or an em dash) instead of zeros.
- **Partial saves stored cycles without flux** — `savePartial` and the chunk-timeout finalize now run the same flux computation the complete path runs, over the cycles stored that session.
- **UI cluster, three batches** —
  - *Error paths:* CycleChart no longer hangs on a permanent spinner when the load throws (error state + Retry); RawStatus never renders bodyless on a rejected read; SyncTime surfaces a failed sync inline and renders the date in local time next to the local clock; ServoCalibration shows a failed state + Retry instead of defaults posing as calibration values, and every servo write reverts the optimistic UI to the last device-acknowledged value on failure.
  - *Inputs, dialogs, indicators:* Settings numeric fields keep raw typed text and parse on blur/submit (a failed parse restores the last valid value; Save Chamber Geometry commits un-blurred text first); the disconnect alert re-arms after every successful reconnect; DownloadProgress renders one row per cycle after CRC retries; the live-readings dot goes muted with a STALE label when the reading age exceeds 3× the stream cadence; PasskeyChangeDialog resets its fields on every open, ignores double-submits, and uses theme tokens.
  - *Chart/data correctness:* regression overlays are drawn from slope + intercept instead of anchored at the first burst point (a flagged first sample no longer drags the line to zero; `FluxResult` now carries the intercept); CycleMetricChart captions "N excluded (flagged)" and draws a dot for single-point series; DataBrowser rejects an inverted custom date range inline and labels single-ended ranges instead of silently showing All; the navigator background follows the theme (no more dark flash between light screens); CycleListItem shows the full µmol·m⁻²·s⁻¹ unit label.

### Compatibility
- No firmware changes required, no schema migrations. Works against the same firmware versions as v0.12.0 (live readings stream still requires v0.17.0+).

## v0.12.0 — Stone-Port UI Refresh + Data-Correctness Fixes (2026-06-12)

### Added
- **Theme system** — light/dark/system mode selector in Settings, backed by a `ThemeProvider` with `useTheme` hook. Inter Tight and JetBrains Mono variable fonts wired into the native bundles. Brand/beacon color constants, semantic color pairs, radii tokens, and font-weight fragments form the foundation.
- **Fx primitive library** — `FxButton`, `FxInput`, `FxChip`, `FxStat`, `FxCard`, `FxSectionLabel`, `FxBotAvatar`, `FxScreenHeader`, `FxSegmented` — typed, theme-aware building blocks used across all ported screens.
- **FluxBot mascot and FluxLogo SVG** — mascot with 9 poses; logo used in `FxScreenHeader` and the scan-screen empty state (sleeping-bot).
- **`CycleMetricChart`** — cycle-level Flux/Slope/R² trend chart on the offline browser.
- **Live readings stream** — app subscribes to `LIVE_READINGS_STREAM` notifications instead of polling `LIVE_READING` (requires firmware v0.17.0+). Legacy polling path removed.
- **`sampleFilters.ts` trust masks** now exclude `reset-gap` and `lid-unexpected` samples in addition to the existing CO2/ENV error flags.

### Changed
- **UI refresh (stone-port)** — every screen ported to Fx primitives and the stone theme: Scan, DeviceCard, DeviceDetail, LiveReadingPanel (3×2 FxStat grid), DataDownload, CycleChart, CycleTrendView, TestCycle, Config, ServoCalibration, CO2Calibration, SyncTime, DeviceTools, RawStatus, Settings. `StatusChip`, `ConfigField`, `FluxResultCard`, and `ToolCard` deleted; replaced by Fx equivalents.
- **DataBrowser** — `OfflineBrowserScreen` and `DataBrowserScreen` merged into one screen; Split view mode removed (List and Trend remain).
- **Scan card** — single source for device name and FW version; Reanimated pulse on the scan-active indicator; sleeping-bot empty state.
- **DeviceDetail** — hero copy reflects lid-stuck status; battery value muted inline.
- **TestCycle** — preview counts aligned to actual firmware test-mode counts; flux hero inlined on the success summary.
- **DataDownload** — summary refreshes after a successful download; cycle/cycles pluralized correctly.
- **TrendChart paths** — migrated to Skia `PathBuilder` API.
- **BLE reads** — timeout added so the operation queue can recover from native hangs.

### Fixed (data correctness)
- **Flux regression precision** — CO2 sample timestamps were fed as Unix epoch seconds to the regression, causing floating-point cancellation that produced slopes ~37% off at typical sample counts. Timestamps are now centered before the fit. All previously stored flux values are recomputed by a one-time database migration on first launch after update.
- **Trust-mask exclusions in flux and charts** — `reset-gap` (0x20) and `lid-unexpected` (0x10) samples are now excluded from flux computation, chart series, and trend aggregation (lid-unexpected only from CO2 — its env readings are still real).
- **Download deduplication** — the old chunk subscription is torn down before a resume re-subscribes, preventing duplicate chunk processing after reconnect.
- **`lastCollected` pointer** — only advances over contiguous CRC-valid cycles and never rewinds. A failed-CRC cycle in the middle of a run no longer causes the pointer to jump past un-downloaded cycles. The download summary now reports actual per-cycle CRC results instead of always claiming success.
- **CO2 calibration** — no longer reads the write-only calibrate characteristic and no longer reports fake success. Reports command delivery and write failures honestly.
- **Database init failure** — a failed database init now shows a real error screen instead of silently running on a broken database. Migration 3 (`cycle_attribution`) is now self-healing like migrations 5 and 6, fixing half-applied installs.
- **Config / passkey rejection by firmware** — writes rejected by firmware v0.19.0+ (non-zero status response) are surfaced with a clear error message and the form resyncs to the device's actual config instead of showing stale user input.
- **Migration geometry fallback** — device geometry is used in the flux recompute migration only when both chamber volume and area are set, matching the download path; falls back to app settings otherwise.

### Compatibility
- Live readings stream requires firmware v0.17.0+. On older firmware the legacy polling shims are gone — upgrade firmware before updating the app or live readings will not work.
- All stored flux/slope/R² values are recomputed on first launch (one-time migration). The migration runs during startup, so the first launch after updating stays on the "Initializing..." screen until it finishes — expect a few extra seconds on large databases.

## v0.11.2 — Low-Battery Chip on Device Detail (2026-05-03)

### Added
- **`DeviceDetailScreen` chip row now shows a `Battery Low` (amber) or `Battery Critical` (red) chip** when device voltage drops below the warning or critical thresholds. The inline voltage number in the device-info grid was the only signal before; the chip is harder to miss.

## v0.11.1 — Flag-Aware Flux Calc + Test Drift Fixes (2026-05-03)

### Fixed
- **`computeFluxResult` no longer drops samples on `ENV_ERROR` alone.** Slope regression runs on the CO2-trustworthy set (no `CO2_ERROR`, `RANGE_ERROR`, or `BLE_GAP`); mean temperature and pressure for the unit conversion run on the env-trustworthy set (no `ENV_ERROR` or `BLE_GAP`). A single BME280 glitch mid-burst no longer throws away the sample's valid CO2 contribution. If every sample has `ENV_ERROR`, slope still computes from CO2 but `flux` returns `null` since the unit conversion has no trustworthy T/P.
- **`CycleChartScreen` valid/total counter** routes through the same flag-aware filter (`co2TrustFilter`) so the displayed sample count matches what feeds the regression.
- **`RawStatusScreen` Last Cycle Flags rendering** — collapsed a dead ternary that left two identical branches (`'No flags' : 'No flags'`).

### Added
- **`src/data/sampleFilters.ts`** — single source of truth for `co2TrustFilter`, `envTrustFilter`, and `countSamples` so flux calc and chart counters cannot drift out of sync.
- **Pre-commit Jest gate.** `lint-staged` now runs `jest --findRelatedTests --bail --passWithNoTests` on staged source files — typically under 10 seconds, scoped to tests reachable from the staged files' import graph.
- **Pre-push Jest gate.** New `.husky/pre-push` runs the full Jest suite. Local stand-in for CI until a remote exists.

### Test maintenance
- **`ServoCalibrationScreen.test.tsx`** mock was missing seven BLE methods that the screen has called since v0.7.1 (`readLidState`, `subscribeLidState`, `unsubscribeLidState`) and the rest-position / move-duration additions (`readServoRestEnabled`, `writeServoRestEnabled`, `readServoMoveDuration`, `writeServoMoveDuration`). All 8 tests in the suite were failing at mount with `TypeError`. Now green.
- **`RawStatusScreen.test.tsx`** assertion changed from `getByText('No flags')` to `getAllByText('No flags').length === 2` — both Status Flags and Extended Flags sections legitimately render that string when both flag sets are zero.

## v0.11.0 — Burst-End Battery Field Removed (2026-04-27)

### Removed
- **`batteryMvBurstEnd` on `CycleRecord` / `CycleSummary` / `CrossDeviceCycleSummary`** and the parser path that populated it. v2/v3 cycles still parse cleanly; the offset-13 byte in v3 cycles is no longer carried into the result.
- **SQLite column `battery_mv_burst_end`** (migration v6, `ALTER TABLE cycles DROP COLUMN`, idempotent via PRAGMA introspection).

### Added
- **Cycle binary format v4 support in the parser.** 13-byte header detected via `CYCLE_EXT_FLAG_V4` (bit 6 of `ext_flags`) with `format_version = 0x04` at offset 10. Three-way version dispatch: V4 → V3 → V2.

### Compatibility
- **Pair with firmware v0.16.7 or later.** v0.11.0 app reads v2/v3/v4 cycles; firmware v0.16.7 emits v4. Older app versions reading v0.16.7 firmware cycles is not supported.
- **Existing rows lose their `battery_mv_burst_end` column on first launch** via migration v6.

## v0.10.0 — Unified Cycle Trend View + Battery Sag Walkback (2026-04-26)

### Removed
- **`batterySagMv` field on `CycleRecord` / `CycleSummary` / `CrossDeviceCycleSummary`** and the derivations that fed it (`CycleParser.ts`, `database.ts` row mappers in `getCyclesFiltered` and `getAllCyclesFiltered`).
- **Battery sag display** on `CycleListItem` (`Δ … mV` line) and `CycleChartScreen` (`sag X.XX V` secondary line). The `cycle-battery-sag` testID is gone with it.

### Why
- The original v0.9.0 framing of `batterySagMv = batteryMv − batteryMvBurstEnd` as a per-cycle pack-health (internal-resistance) signal was wrong. A 17-hour burn-in on firmware v0.16.2 showed the delta was non-positive in 7 of 8 cycles — the opposite of what a real burst-load sag would produce. The firmware capture site sits *after* `open_lid()` returns, so the rail is on its servo-release recovery curve rather than under burst-cadence sensor load. Both `batteryMv` and `batteryMvBurstEnd` are still useful as snapshots-at-known-points for trending pack state cycle-over-cycle, but their delta is dominated by transient recovery and shouldn't be displayed as sag. See firmware `CHANGELOG.md` v0.16.0 (revised).

### Compatibility
- **No schema change.** SQL columns `battery_mv` / `battery_mv_burst_end` stay; the derivation was app-side only.
- **No firmware change required.**

### Added
- **Trend view on Data Browser.** New header toggle swaps between the cycle list and a sample-level trend visualization for the same filter set. Three stacked charts: CO₂ (always top) plus two user-selectable measurements (temperature / humidity / pressure). Two display modes:
  - **Overlay** — every cycle aligned to its baseline→burst phase break (t=0 = lid event), aggregated as median + IQR band across cycles. Optional "Show traces" overlays each individual cycle as a faint line under the band so outliers stay visible.
  - **Spanning** — every cycle plotted at its real wall-clock timestamp on a single continuous axis covering the active filter range. Each cycle is one line, color-graded older→newer.
- **`getSamplesForCycles` batched DB query** (`src/data/database.ts`) — single `SELECT … WHERE cycle_id IN (…)` round-trip in place of N per-cycle queries. Powers the trend view's bulk-load.
- **`cycleTrendAgg.ts` aggregation primitives** — `computePhaseBreak`, `alignToPhaseBreak`, and `binAndAggregate` (5-second bins, lower/upper-half median IQR). Pure, unit-tested.
- **`phase` field on `Sample`** — TypeScript declaration of an existing runtime property; lets new code use `s.phase === 'burst'` without an `as any` cast.

### Changed
- **`CycleTrendView` and `TrendChart`** are new screen / component pairs respectively; `OfflineBrowserScreen` now conditionally renders one of them in place of the cycle list.
- **Jest global timeout** raised to 30s (`jest.config.js`) — empirically required for React Native test-renderer cold-start under WSL2; the new screen test pays this cost on first run.

### Compatibility
- No firmware changes. No schema migrations. Works against existing v3+ cycle data.

## v0.9.1 — Battery Migration Self-Heal (2026-04-26)

### Fixed
- **Cycle transfers no longer fail silently after the v0.9.0 schema bump.** On at least one device the v0.9.0 install ended in a half-state where `schema_meta.schema_version` was recorded as `4` but the v4 ALTERs (`battery_mv`, `battery_mv_burst_end` columns on `cycles`) didn't actually take effect — likely an op-sqlite quirk with manual `BEGIN`/`COMMIT` strings sent through `db.execute()`. The result: `insertCycle` / `insertCycleBatch` threw `[op-sqlite] sqlite query error: table cycles has no column named battery_mv` for every cycle, the BLE transfer pipeline logged the error, but the UI showed "downloaded" and the pending count never decremented because no row ever committed.

### Added
- **Migration v5 — `cycle_battery_fields_idempotent`** — programmatic migration that reads `PRAGMA table_info(cycles)` and runs the v4 ALTERs only for columns that are still missing. Self-heals any device stuck in the v4 half-state. Future migration bumps that need conditional / introspective DDL can use the same function-based pattern.
- **`Migration.up` accepts a function** — the existing `string[]` form is preserved; new migrations needing PRAGMA-driven decisions can pass `(sqlExec, sqlQuery) => Promise<void>` instead.

## v0.9.0 — Per-Cycle Battery in Offline Browser (2026-04-25)

> **Walked back in v0.10.0:** the `batterySagMv` field and its display were removed after burn-in showed the sag/internal-resistance interpretation was wrong. The other battery fields below are unchanged.

### Added
- **`batteryMv`, `batteryMvBurstEnd`, `batterySagMv`** on `CycleRecord` — populated by `CycleParser.ts` when the cycle is firmware-format v3 (detected via `ext_flags` bit 7). v2 cycles get `null` for all three. Sag is the per-cycle internal-resistance signal: trended across cycles, rising sag indicates pack aging. Pairs with firmware v0.16.0.
- **Battery cell on `CycleListItem` rows** — shows `BatteryReadout` (color-coded, hysteresis) plus a small `Δ … mV` line for the sag. v2 cycles render `—`.
- **Battery stat on `CycleChartScreen`** — same `BatteryReadout` value with a secondary "sag X.XX V" line.

### Changed
- **`CycleParser.ts`** — bit-flag version detection (`ext_flags & 0x80`) selects between the 10-byte v2 header and the 15-byte v3 header. CRC validation is unchanged.
- **SQLite migration v4** adds `battery_mv` / `battery_mv_burst_end` columns to `cycles`. Pre-existing rows get `NULL` for both. `insertCycle` / `insertCycleBatch` persist the parsed values; `getCyclesFiltered` / `getAllCyclesFiltered` read them and derive `batterySagMv`. Without this plumbing the parser fields were dropped at insert time and the new UI rendered `—` for every row.

### Compatibility
- **Pre-existing v2 cycles** (transferred from devices still running firmware ≤ v0.15.x) parse cleanly with `null` battery fields.
- **Requires firmware v0.16.0** for the new fields to be populated. Older firmware writes v2 cycles only; everything still parses, battery just stays `null`.

## v0.8.4 — Scan Screen Stale State (2026-04-25)

### Fixed
- **Stale "advertising"/"Connected" card on the Scan screen.** Previously, after connecting to a Fluxbot and either letting the firmware idle-time-out or returning from another screen, the device kept rendering as a live scan result with a stale "Connected" badge until something else triggered a re-render. The live `devices` Map was never cleared on focus-return and `ScanScreen` had no subscription to `BleManagerDisconnectPeripheral`. (`src/screens/ScanScreen.tsx`)
- **Scan button silently doing nothing on cold boot.** `FluxbotBLE.stopScan()` called `BleManager.stopScan()` directly without `ensureInitialized()`. The new idempotent `startScan` guard awaits `ble.stopScan()` before the very first `ble.startScan()`, which deadlocked because `BleManager.start()` had never run. Mirroring the pattern used by `startScan`/`connect` — call `ensureInitialized()` first — fixes it. (`src/ble/FluxbotBLE.ts:177`)
- **Connected peer disappearing from the scan list.** Connected BLE peripherals stop advertising, so they never repopulate after the focus-restart clears the live Map. The connected peer is now promoted to the top of the list with the full `DeviceCard` (RSSI / battery / firmware / cycles / Connected badge), sourced from `ble.getCachedDevice(mac)` — the `ConnectedDevice` built at connect time. Slim cached-row variant with a Connected badge is the fallback when the live cache isn't yet populated (mid-reconnect). (`src/screens/ScanScreen.tsx`)

### Changed
- **Scan lifecycle is now focus-driven.** Returning to the Scan screen clears stale entries and starts a fresh 30-second scan; navigating away stops it. `startScan` is idempotent — cancels any pending timer and stops any active scan before restarting — so focus-in, BT-toggle, and the explicit Scan button never race.
- **`ScanScreen` subscribes to `BleManagerDisconnectPeripheral`.** A disconnecting peer is dropped from the live Map immediately; no more stale "advertising" cards after the firmware's idle-timeout closes the link.
- **`startScan` bails out if focus left while permissions were pending.** Closes a Android-first-run leak where the system permission dialog could suspend `startScan` long enough for the user to navigate away, then `setScanning(true)` and a 30-s scan timer would fire on an unfocused screen with no UI to cancel them.

## v0.8.3 — Live Reading Sensor Error Surfacing (2026-04-23)

### Fixed
- **Live Readings panel no longer freezes when a single sensor fails.** Previously, any sensor fault (typically BME280) caused firmware to respond to LIVE_READING with a 1-byte `0x02` error, and the app's `readLive()` returned `null` — silently dropping CO2, battery, and lid state from the UI as well. Pairs with firmware v0.15.8.

### Added
- **`parseLiveReadingPayload`** (`src/ble/readLiveParser.ts`) — pure parser for the new 13-byte LIVE_READING payload (12 bytes prior data + 1 byte `flags`). Decoupling the parse logic enables direct unit testing without `BleManager` mocks.
- **`flags` field on `LiveReading`** — surfaces `SAMPLE_FLAG_CO2_ERROR (0x01)` and `SAMPLE_FLAG_ENV_ERROR (0x02)` from firmware.
- **`ErrorIcon` in `LiveReadingPanel`** — Unicode ⚠ in warning amber (`#D97706`, matching `BatteryReadout` warning color) renders next to any metric whose sensor reported an error. Uses `co2-error-icon`, `temp-error-icon`, `humidity-error-icon`, `pressure-error-icon` testIDs.

### Changed
- **`FluxbotBLE.readLive()`** — single-byte error map drops the `0x02` entry; `0x01` busy and `0x03` rate-limited preserved.

### Compatibility
- **Requires firmware v0.15.8 or newer.** The 13-byte payload is mandatory — no backwards compatibility with the 12-byte v0.15.7.x format.

## v0.8.2 — Battery Visibility on Live Surfaces (2026-04-22)

### Added
- **`BatteryReadout` component** (`src/components/BatteryReadout.tsx`) — shared presentational component that renders battery voltage with threshold-based color: amber (`#D97706`) below 10.2 V (warning), red (`#DC2626`) with underline below 9.0 V (critical), muted grey (`#9CA3AF`) for `N/A`. Optional `previousLevel` prop enables hysteresis on advert-driven sources to prevent color jitter near thresholds.
- **`batteryThresholds` module** (`src/ble/batteryThresholds.ts`) — single source of truth mirroring `firmware/include/power.h:33-34` constants (`BATTERY_WARNING_MV`, `BATTERY_CRITICAL_MV`) plus a `batteryLevel(mv, previous?)` helper with 100 mV hysteresis applied when transitioning out of warning or critical levels.

### Changed
- **`DeviceCard`** (`src/components/DeviceCard.tsx`) — battery rendered via `BatteryReadout` with `useState`/`useEffect`-managed `previousLevel` for advert-jitter-resistant hysteresis. Replaced the inline `formatVoltage` helper. Numeric format aligned to "12.1 V" (with space) instead of the prior "12.1V".
- **`DeviceDetailScreen`** (`src/screens/DeviceDetailScreen.tsx`) — Battery Info row now uses `BatteryReadout`. `InfoRow.value` widened to `string | React.ReactNode`. Negative `batteryMv` now treated as N/A (was previously rendered as a negative voltage string).
- **`LiveReadingPanel`** (`src/components/LiveReadingPanel.tsx`) — Battery cell uses `BatteryReadout`. `ReadingCell.value` widened to `string | React.ReactNode`; `unit` made optional with conditional render. Note: the " V" suffix on the battery cell now renders at the same prominence as the value (20 px monospace) instead of the small muted subscript used by the other cells (CO₂, Temp, Humidity, Pressure). Visual inconsistency — accepted for v1; logged as polish in `project_app_battery_ui_gaps.md`.
- **`RawStatusScreen`** (`src/screens/RawStatusScreen.tsx`) — Battery section keeps the raw mV uncolored (debug-grade) and routes the parenthesized voltage portion through `BatteryReadout` for color. `testID="battery-display"` preserved on the colored inner Text.

### Compatibility
- No firmware changes. No schema or migration changes. Per-cycle battery_mv display in the offline browser is deferred until the firmware cycle format v3 carries it.

## v0.8.1 — Connect Race Fix (2026-04-19)

### Fixed
- **Duplicate `connect()` race during reconnect-success** — a second `FluxbotBLE.connect(mac)` call for the same device (e.g. `DeviceDetailScreen`'s mount `useEffect` firing during a `Reconnect.attempt()` retry) no longer starts a parallel full-connect flow with duplicate service discovery and a second pass of 13 characteristic reads. Concurrent callers now await the same in-flight promise, and the most recent caller's `onDisconnect` callback wins. Cosmetic fix — no data loss was observed from the race, but the duplicate GATT traffic stressed the operation queue.

### Changed
- `FluxbotBLE` exposes `isConnectingNow` (boolean getter) so callers can skip re-dispatching a connect() while one is already in flight. `DeviceDetailScreen`'s auto-connect `useEffect` uses it as a defense-in-depth gate.
- Extracted `installDisconnectListener` private helper on `FluxbotBLE` so both the normal connect flow and the in-flight guard's re-entry path can swap in a fresh `onDisconnect` without duplicating the listener body.

## v0.8.0 — Device Management & Cycle Attribution (2026-04-19)

### Added
- **Forget device** — long-press a device card on the Scan screen to open a Forget confirmation. Forgetting hides the device from the main scan list while preserving its downloaded cycles in the database.
- **Restore hidden devices** — Settings now lists forgotten devices with a Restore action to bring them back to the Scan screen.
- **Cycle attribution at insert time** — each cycle row is stamped with `device_id` and `site_id` from the device record at the moment of insert (DB migration v3). Cycles remain attributable even if the device is later renamed or forgotten.
- **Offline browser pair filtering** — the offline data browser now filters cycles by the (deviceId, siteId) pair instead of by deviceId alone, so a device that was used at multiple sites lists each (device, site) bucket separately.

### Changed
- **Sync Clock button** on the device detail screen now navigates to the SyncTime screen instead of firing a one-shot alert. The SyncTime screen shows live device/phone time, drift, and a "Corrected Xs of drift" confirmation, so the user can verify the sync actually took.
- `getCyclesFiltered` now reads cycle labels directly from the cycle row (no JOIN against `devices`), making cross-device queries cheaper and resilient to forget/restore.
- New DB helpers: `forgetDevice`, `unhideDevice`, `getHiddenDevices`. `getAllDevices` filters hidden devices and exposes the `hidden` flag in its return type.
- `getDistinctDevicesAndSites` groups by the (deviceId, siteId) pair.
- `ScanScreen` refreshes its device cache on focus so a Restore in Settings is reflected immediately on return.

### Database
- **Migration v3** — adds `devices.hidden` flag and `cycles.device_id` / `cycles.site_id` attribution columns. Existing cycles are backfilled from the matching device row at migration time.

## v0.7.1 — Lid State Read-on-Mount (2026-04-18)

### Fixed
- **Lid status badge stays blank on Coded PHY** — the badge on the servo calibration screen previously waited for a notification to populate, but the firmware's initial "forced" notify on subscribe can be dropped on long-range PHY with no fallback. Now reads `LID_STATE` (0x0024) once on mount for a deterministic initial value. Notification subscription still drives live updates.
- **Main device page lid chip was hardcoded to "Lid open"** — now reflects the real hall-sensor state. Populated via the existing live-reading poll (every 15 s) so no extra BLE traffic. Before first reading arrives, renders "Lid unknown" (grey) instead of lying.

### Changed
- `LiveReading` includes `lidClosed: boolean | null` — null when the characteristic is unreadable (firmware <v0.15.3 — notify-only).
- `LidChip` accepts `isOpen: boolean | null`; null renders a grey "Lid unknown" chip.

### Requires
- Firmware v0.15.3+ for read-on-demand lid state. Falls back gracefully on older firmware: the fields remain null / "Lid unknown" but notifications continue to work on the servo screen.

## v0.7.0 — Lid State & Servo Settings (2026-04-17)

### Added
- **Lid State subscription** (UUID 0x0024) — real-time hall sensor feedback via BLE notifications. Servo calibration screen shows a live "Lid: OPEN / CLOSED" pill above the slider.
- **Extended status flags** — 0x001D now parsed as 2 bytes (`status_flags` + `ext_flags`). `ext_flags` bit 0 (lid-drifted) rendered as a badge on cycle list items and device detail.
- **Servo rest position toggle** — switch on servo calibration screen to enable/disable the rest-return step after open/close movements. When disabled, the servo stops at the target position. Reads/writes UUID 0x0025.
- **Servo movement speed slider** — slider on servo calibration screen (0–5000ms) controlling how smoothly the servo moves between positions. At 0, servo jumps instantly (legacy behavior). Reads/writes UUID 0x0026.

### Fixed
- **Servo calibration marker type** — `markerPercent` return typed as `DimensionValue` to satisfy strict TypeScript checks.

### Requires
- Firmware v0.15.0+ for lid state, servo rest enable, and servo move duration characteristics (gracefully degrades on older firmware — controls read defaults)

## v0.6.0 — Offline Data Browser (2026-04-13)

### Added
- **Offline Data Browser** — browse all downloaded cycles across all devices without a BLE connection. Accessible via "Browse Data" button on ScanScreen.
- **Cross-device query functions** — `getCyclesFiltered` and summary queries aggregate cycles from all devices with site/device/date filtering.
- **Site filter** — filter by site name including UNKNOWN sites. Device label shown on each cycle list item for cross-device context.
- **Select All / Deselect All toggle** — batch select cycles for CSV export.
- **`CrossDeviceCycleSummary` type** — typed query results for the offline browser.

### Fixed
- **Cycle ordering** — `getCyclesFiltered` now orders by `cycle_number` instead of timestamp for consistent display.
- **Async cleanup** — guarded async calls in `OfflineBrowserScreen` `useFocusEffect` to prevent state updates after unmount.

## v0.5.5 — ScanScreen Restyle & Batched DB Inserts (2026-04-13)

### Added
- **FluxWaveLogo SVG component** — custom logo displayed in the ScanScreen header.
- **Lucide icons** — `lucide-react-native` added for consistent iconography across the app.
- **ScanScreen restyle** — redesigned header with logo and Lucide icons, status dot and site name on DeviceCard, scan status line, cached device row restyle, empty state hint.
- **Batched DB inserts for data transfer** — `insertCycleBatch` uses op-sqlite's `executeBatch` to write cycles and samples in bulk. `DataTransferManager` buffers parsed cycles and flushes in batches with deferred flux computation.
- **Batch driver** — `executeBatch` wired into the database abstraction layer for bulk INSERT/UPDATE operations.

### Changed
- **Flux computation deferred** — flux UPDATEs batched and run after all cycles are stored, replacing per-cycle inline computation during transfer.

### Fixed
- **ScreenHeader left spacer** — skip spacer when using children layout mode to prevent misalignment.
- **Nested transaction crash** — removed manual `BEGIN`/`COMMIT` from `insertCycleBatch` since op-sqlite's `executeBatch` manages its own transaction.

## v0.5.4 — Cycle Download Timeout Fix (2026-04-12)

### Fixed
- **False "Chunk timeout" on long downloads** — `DataTransferManager` no longer trips its 30 s chunk-arrival watchdog after the firmware has delivered all chunks on the wire. The watchdog is cancelled once the assembler reports the final cycle has arrived, and the background drain is allowed to complete without interference.
- **Genuine BLE stall handling** — when the watchdog does fire (real mid-transfer stall), the timeout handler now awaits the completion of the in-flight DB drain before committing `lastCollected`. Previously the commit captured a partial count, then a second commit overwrote it as the queue finished draining.
- **Double-finalize race** — terminal state transitions (`complete`/`error`/`cancelled`) are guarded by a `finalized` flag so the first caller wins. Previously a timeout followed by an async drain completion could silently flip the UI status from `error` back to `complete`.

### Added
- **`receivedCycles` field on `TransferState`** — tracks cycles that have arrived on the BLE wire, independent of how many have been written to SQLite.
- **Dual-fill progress bar** — `DownloadProgress` renders a dark-green "received" fill behind the bright-green "stored" fill, making the receive-vs-save lag visible during long downloads. Status text switches to "Saving X of N" when the drain is catching up after BLE delivery completes.

## v0.5.3 — Connect Lifecycle Fixes (2026-04-10)

### Fixed
- **Wrong passkey dead-end** — entering the wrong passkey previously left the user stuck on DeviceDetailScreen with no feedback. `createBond` errors are no longer swallowed — auth failures set `lastConnectFailedAuth` and rethrow, surfacing a "Pairing Failed — check your passkey" alert with navigation back to Scan.
- **Stale disconnect classification** — `intentionalDisconnect` and `disconnectReason` flags now reset at the top of `connect()` instead of after async BLE operations. Fixes field-logged case where a disconnect 39s after a manual one was classified as "intentional" using the previous session's flag.
- **Silent unexpected disconnect** — when `Reconnect.attempt()` exhausts retries and fires `onDisconnect` with classification `'unexpected'`, DeviceDetailScreen now shows a "Connection to device was lost" alert instead of doing nothing.
- **Duplicate alert on auth failure** — the generic "Connection Failed" alert from `handleConnect` catch is suppressed when `lastConnectFailedAuth` is true, since the disconnect-listener path already shows the more helpful passkey-specific alert.
- **KeepAwake TurboModule codegen** — added `codegenConfig` to `package.json` so the native module is properly generated.
- **KeepAwake `currentActivity` lookup** — uses `reactApplicationContext.currentActivity` instead of direct cast.
- **KeepAwake module registry** — switched from `TurboModuleRegistry` to `NativeModules` for compatibility.

### Added
- **`auth_failed` disconnect classification** — new variant in `DisconnectClassification` union, takes precedence over all other classifications in `classifyDisconnect()`.
- **Bluetooth state banner** — ScanScreen checks BT state on mount and listens for changes. Shows red "Bluetooth is off — Tap to enable" banner with `enableBluetooth()` system prompt. Device taps gated when BT is off; scan auto-starts when BT turns on.
- **Connection-aware navigation** — unified alerts and status chips across screens.

### Changed
- Uniform pill styling for all header buttons (including Back button).
- SyncTimeScreen header title no longer conflicts with button text.
- Flaky test timeouts increased where the default 5s was insufficient.

## v0.5.2 — Transfer Resume (2026-04-06)

### Added
- **Transfer resume on reconnect** — `DataTransferManager.resume()` re-requests remaining cycles from `lastCompleteCycle + 1` after a successful reconnect. Already-downloaded cycles are preserved.
- **Partial save on reconnect failure** — `DataTransferManager.savePartial()` writes `lastCollected` for whatever was completed before the connection dropped.
- **Resume indicator** — DownloadProgress shows "Resumed — cycle X of Y" instead of "Downloading" after a reconnect resume.
- **DataDownloadScreen reconnect wiring** — reconnect overlay, auto-resume on successful reconnect, auto-save on failed reconnect.

### Fixed
- **Unhandled async error in resume** — `resume()` async IIFE now catches errors and surfaces them as transfer errors instead of silently losing them.

## v0.5.1 — Connection Resilience (2026-04-06)

### Added
- **Auto-reconnect on unexpected disconnect** — `Reconnect` class with exponential backoff (1s, 2s, 4s, max 3 attempts). Only triggers on unexpected disconnects — intentional, timeout, battery, and reed switch disconnects are classified and handled separately.
- **Disconnect classification** — FluxbotBLE subscribes to the firmware's DISCONNECT_REASON characteristic (UUID 0x0023) on connect. Reason byte maps to: idle timeout, low battery, DFU reboot, reed switch, or unexpected.
- **Reconnect overlay** — DeviceDetailScreen and DataDownloadScreen show "Reconnecting... (attempt N/M)" during auto-reconnect attempts, with "Back to Scan" on failure.
- **Classification-aware disconnect messages** — "Device disconnected — idle timeout" / "low battery" / "reed switch" instead of generic "Connection lost."
- **`onReconnectState()` observer** — screens subscribe to reconnect progress via callback on FluxbotBLE singleton.

### Fixed
- **Recursive reconnect guard** — `isReconnecting` flag prevents nested reconnect chains when `connect()` inside a reconnect attempt itself disconnects.
- **DFU_REBOOT classified as shutdown** — prevents auto-reconnect against a device rebooting into bootloader.

### Requires
- Firmware v0.13.0+ for disconnect reason notifications (gracefully degrades on older firmware — all disconnects classify as unexpected)

## v0.5.0 — Keep-Awake (2026-04-06)

### Added
- **Screen keep-awake during data transfer** — DIY Android Turbo Module (`KeepAwakeModule.kt`) using `FLAG_KEEP_SCREEN_ON`. Activates when download starts, deactivates on complete/fail/cancel.
- **`useKeepAwake` hook** — React hook wrapping native module with automatic cleanup.
- **Turbo Module codegen spec** — `NativeKeepAwake.ts` for New Architecture compatibility.

## v0.4.4 — ScreenHeader & UX Polish (2026-04-06)

### Changed
- **Action buttons styled as tinted pills** — header action buttons (Disconnect, CSV, Refresh) now render with rounded pill shape, 10% opacity tinted background matching their action color, and increased horizontal padding. Back button remains plain text.
- **Consistent 6px spacing below header divider** across all screens.

### Added
- **Shared ScreenHeader component** — consistent header across all 13 screens with back button, centered title, and configurable action buttons. Replaces per-screen ad-hoc headers.
- **Cycle status indicators** — CRC and completeness badges on cycle list items, gap samples filtered from charts.
- **Drift chip on DeviceDetail** — color-coded clock drift value in status row, refreshes on focus return from Sync Time.
- **Keyboard-aware scrolling** — input screens (Config, Settings, Chamber Geometry) scroll with keyboard toolbar via `react-native-keyboard-controller`.

### Fixed
- **bytesReceived counter** — increments before chunk assembly so progress reflects all received notifications.
- **Download size estimate** — uses device config from DB instead of hardcoded sample size.
- **Polling interval** — uses loaded settings value instead of stale React state on DeviceDetail.
- **Clock drift threshold** — wired to DeviceDetail alert bar and sync button color, not just SyncTime screen.

### Changed
- **Download screen layout** — action button pinned to bottom, removed maxHeight on cycle list so parent scroll view handles overflow, newest cycles shown first.

## v0.4.3 — Test Cycle & Data Transfer Fixes (2026-04-05)

### Added
- **CSV export: `status_flags` and `ext_flags` columns** — cycle-level flags now included on every sample row. `ext_flags=0x01` identifies test cycles for post-processing. Existing per-sample flags column renamed to `sample_flags` for clarity.
- **"Not on this phone" indicator** on DataDownload screen — shows count of cycles collected by another device but not stored locally.

### Fixed
- **Pending count uses device `lastCollected`** — test cycle auto-downloads no longer inflate the pending count or skip sequential downloads.
- **Test cycle auto-download preserves `lastCollected`** — `skipLastCollected` option prevents the sequential download pointer from jumping past uncollected cycles.
- **SampleChart regression line precision** — uses reference-point math instead of large-timestamp intercept to avoid floating point errors.
- **SampleChart visual fixes** — dashed regression line renders correctly, scatter dots on sample points, phase separator with "Burst >>" label, slope annotation in bottom-right, press-to-inspect works on both baseline and burst phases.
- **CSV export file sharing** — uses internal storage for Android base64-to-file conversion.
- **Custom date filter** — uses local day boundaries matching user expectation.

### Requires
- Firmware v0.12.2+ (cycle index offset fix)

## v0.4.2 — CSV Export Fix (2026-04-04)

### Fixed
- **CSV export shares as file, not text** — uses base64 data URI via `react-native-share` so the share sheet presents a `.csv` file attachment instead of raw text

## v0.4.1 — Phase 4 Completion (2026-04-04)

### Added
- **File-based CSV export** — uses `react-native-share` with proper `.csv` filename and MIME type. Share sheet now shows a file attachment instead of raw text.
- **Test Cycle auto-download** — completed test cycles are automatically downloaded via `DataTransferManager`, stored in SQLite with flux computation. "View Cycle" button navigates to CycleChart.
- **Unit display settings** — `tempUnit` (°C/°F) and `pressureUnit` (hPa/mbar/mmHg) from Settings now affect LiveReadingPanel and CycleChart temperature labels. Raw SI units preserved in database and CSV export.
- **Unit conversion module** — `convertTemp`, `tempLabel`, `convertPressure`, `pressureLabel` with full test coverage.
- **Native date picker** — custom date range filter in Data Browser uses `@react-native-community/datetimepicker` instead of raw TextInput.
- **SampleChart improvements** — dashed regression line (Skia `DashPathEffect`), phase separator vertical line with "Burst →" label, slope annotation (ppm/min) on regression line, press-to-inspect (tap for exact values), animated path transitions, synced X-axis domain across CycleChart's three charts, live mode domain tracking for TestCycle.
- **Settings wired up** — `liveReadingIntervalSec` controls BLE polling rate (was hardcoded 5s), `clockDriftThresholdSec` controls drift warning colors in SyncTime.

### Changed
- **SampleChart** migrated from deprecated `axisOptions` to v41 `xAxis`/`yAxis`/`frame` props on CartesianChart
- **CycleChart** temperature data converted per unit setting, all three charts share synced X-axis domain

### Fixed
- **DeviceToolsScreen test** — updated stale test that expected Test Cycle to be disabled (was enabled in v0.4.0)
- **FluxResultCard test** — updated to match compact card layout from v0.4.0 redesign

### Dependencies
- Added: `react-native-share` ^12.2.6, `@react-native-community/datetimepicker` ^9.1.0
- Jest mocks added for react-native-share, datetimepicker, and @shopify/react-native-skia

### Known Issues
- victory-native Skia deprecation warnings in console (upstream issue)
- 3 pre-existing test failures (database transaction mock, ConfigScreen timeout, SyncTimeScreen sync button timeout)

### Requires
- Firmware v0.12.2+ (cycle index offset fix)

## v0.4.0 — Visualisation & Export (2026-04-04)

### Added
- **Data Browser Screen** — browse downloaded cycles with filter presets (7 days, 30 days, All, Custom date range). Multi-select with long-press for batch CSV export via system share sheet.
- **Cycle Chart Screen** — stacked CO2/Temperature/Humidity charts with baseline (muted) and burst (bold) line series, phase separator, and linear regression overlay on burst CO2 data. Dynamic layout measures header height to fit all three charts on screen.
- **Flux calculation module** — linear regression (OLS) on burst CO2 samples, ideal gas law flux formula (µmol m⁻² s⁻¹). Full test coverage with known input/output pairs.
- **Flux at download time** — DataTransferManager computes and stores flux/slope/R² for each cycle immediately after download, using device or app-default chamber geometry.
- **Flux result card** — compact single-row display of flux, slope, R², and chamber geometry. Shows "No flux data" placeholder for cycles without burst phase.
- **Test Cycle Screen** — trigger test cycle via BLE, live-updating CO2 chart with real-time regression line and flux estimate during burst phase. Completion detected by sample index.
- **Settings Screen** — app-level preferences: temperature units (C/F), pressure units (hPa/mbar/mmHg), CSV export format (ISO/Unix timestamps, comma/tab delimiter), chamber geometry (diameter + height with auto-computed volume/area and explicit Save button), clock drift threshold, live reading interval, clear database.
- **Chamber geometry calculator** — enter cylinder diameter and height in mm, app computes area (cm²) and volume (mL) automatically.
- **CSV export module** — metadata header block with device/site/cycle info, configurable delimiter and timestamp format. Single-cycle and multi-cycle export functions.
- **Live sample BLE parser** — decodes 16-byte LIVE_SAMPLE (0x0019) notifications for test cycle streaming.
- **SQLite settings storage** — app settings persisted in `settings` table (migration v2), no AsyncStorage dependency.
- **Database query functions** — filtered cycle queries (by date preset or custom range), typed sample queries, flux update, chamber geometry read/write.
- **Browse Data button** on Device Detail screen
- **Settings gear icon** on Scan screen header
- **Android immersive mode** — navigation bar auto-hides, swipe to reveal

### Changed
- **SampleChart** uses victory-native v41 API (CartesianChart + Line) with Skia font for axis labels
- **DeviceCard** wrapped in `React.memo` for FlatList performance
- **ScanScreen** device sort wrapped in `useMemo`
- **FluxResultCard** redesigned as compact single-row layout

### Fixed
- **FK constraint on cycle re-download** — `INSERT OR REPLACE` on cycles failed when existing samples referenced the old row. Now deletes orphan samples before replacing.
- **victory-native native dependencies** — added react-native-reanimated, react-native-worklets, react-native-gesture-handler, @shopify/react-native-skia as direct dependencies with reanimated Babel plugin.
- **Import case sensitivity** — `./uuids` → `./UUIDs` for Windows Metro compatibility
- **Metro worktree exclusion** — `.worktrees/` added to Metro resolver blockList

### Dependencies
- victory-native, react-native-svg, date-fns
- react-native-reanimated, react-native-worklets, react-native-gesture-handler, @shopify/react-native-skia
- react-native-share deferred to v0.4.1 (built-in Share API used as interim)

### Known Issues
- victory-native Skia deprecation warnings in console (upstream issue)
- CSV export and Test Cycle auto-download addressed in v0.4.1

### Requires
- Firmware v0.12.2+ (cycle index offset fix)

## v0.3.0 — Data Transfer & Storage (2026-04-03)

### Added
- **Data Download Screen** — range selector with pre-filled pending cycles, live progress bar, per-cycle CRC status badges, cancel support, external sync reconciliation
- **BLE data transfer pipeline** — `subscribeCycleData`, `requestCycleRange`, `writeLastCollected` methods on FluxbotBLE, all through GATT queue
- **ChunkAssembler** — reassembles chunked BLE notifications into complete cycle blobs using offset-based placement
- **CycleParser** — decodes binary cycle records (10-byte header + 13-byte samples + CRC32-IEEE footer)
- **CRC32-IEEE** — pure TypeScript implementation with precomputed lookup table, matches Zephyr's `crc32_ieee()`
- **DataTransferManager** — orchestrates subscribe → request → reassemble → parse → store → update lastCollected. Async completion queue prevents race conditions. 30s chunk timeout, cancel, partial save on error.
- **SQLite cycle/sample storage** — `insertCycle` with transaction-wrapped INSERT + sample rows, `getCycle`, `getSamples`, `getCyclesForDevice`, `updateLastCollected`, `getMaxCycleNumber`
- **DownloadProgress** and **CycleStatusBadge** components
- **Device upsert on connect** — DeviceDetailScreen persists device to DB after connecting
- **Pending cycle refresh** — `useFocusEffect` re-reads cycle count and lastCollected when DeviceDetailScreen regains focus
- **MTU negotiation** — requests MTU 247 after service discovery for efficient chunk transfer
- **Coded PHY on connect** — passes `{phy: PHY_LE_CODED}` to `BleManager.connect()`
- **patch-package** — patches react-native-ble-manager to dispatch `onCharacteristicChanged` via `mainHandler.post()` for bridgeless mode compatibility
- **BleManager event emitter** — all event listeners use BleManager's built-in `addListener` instead of standalone `NativeEventEmitter`
- Polling paused during data transfer to reduce GATT contention

### Requires
- Firmware v0.12.1+ (GATT attribute offset fix, dedicated transfer workqueue)

## v0.2.10 — UI Polish (2026-03-29)

### Changed
- Two-column device info layout on Device Detail
- DIS firmware version read from standard BLE service
- Live reading panel layout improvements

## v0.2.9 — Clock Drift Fix (2026-03-29)

### Fixed
- Clock drift display no longer ticks every second

## v0.2.8 — Disconnect Fix (2026-03-29)

### Fixed
- Disconnect button now actually disconnects BLE

## v0.2.7 — Pause Polling in Device Tools (2026-03-29)

### Fixed
- **Device Tools BLE reads delayed** — polling is now paused on entering Device Tools and resumed on exit. Prevents servo/config/sync reads from queuing behind poll cycles.

## v0.2.6 — BLE Connection Reliability (2026-03-28)

### Fixed
- **Faster BLE discovery** — added `scanMode: SCAN_MODE_LOW_LATENCY` for Coded PHY scanning on Android. Device appears in scan list almost instantly instead of 30+ seconds.
- **Post-discovery delay** — 400ms delay after service discovery before first GATT read, reducing first-attempt status=133 failures on Android.
- **Servo marker flicker** — warning banner no longer causes layout shift when hold is toggled (was briefly unmounting slider position markers).

## v0.2.5 — Servo Calibration Redesign (2026-03-28)

### Changed
- **Complete servo calibration screen redesign** — single card layout with hold-first workflow (hold → slider → save). Removed redundant "Move to" button and separate save card.
- **Hold toggle at top** — slider and buttons dimmed at 35% when hold is off, with "Enable hold to move servo" hint
- **Slider position markers** — colored tick marks show saved Open (green), Rest (blue), Closed (red) positions on the slider track
- **Long-press to save** — position buttons are now dual-purpose: tap to go, long-press to save current position. Toast confirms save.
- **Auto-enable hold** — tapping a position button auto-enables hold if off
- **Button order** — Open / Rest / Closed (rest between extremes, matching physical positions)
- **Colors** — consistent green=Open, blue=Rest, red=Closed everywhere

### Fixed
- **Safe area insets** — all Device Tools screens now respect status bar safe area (DeviceTools, ServoCalibration, Config, SyncTime, RawStatus, CO2Calibration)

### Requires
- Firmware v0.11.2+ (servo position GATT characteristics)

## v0.2.4 — Servo Calibration Improvements (2026-03-28)

### Added
- **"Go to" quick buttons** on servo calibration screen — jump to saved Open, Closed, or Rest positions (reads new firmware 0x001F/0020/0021 characteristics). Shows saved µs value on each button.
- BLE read methods for saved servo positions (`readServoOpenUs`, `readServoClosedUs`, `readServoRestUs`)

### Changed
- **Button colors** — consistent across "Go to" and "Save as" rows: green=Open, red=Closed, blue=Rest
- "Save as" buttons now update the local "Go to" values immediately

### Requires
- Firmware v0.11.2+ (servo position GATT characteristics)

## v0.2.3 — BLE Operation Queue (2026-03-27)

### Fixed
- **GATT_BUSY / GATT_ERROR on Android** — All BLE read/write operations now serialize through a FIFO promise-chain queue. Fixes status=14 (GATT_BUSY) when writing TIME_SYNC during polling, and status=133 (GATT_ERROR) when writes collide with in-flight reads. Supersedes the v0.2.2 ConfigScreen-only fix with a systemic solution.

### Added
- **`pausePolling()` / `resumePolling()`** — Screens that need exclusive BLE access (data download, DFU) can pause background polling and restore it after. Ready for Phase 3 data transfer.

## v0.2.2 — Hardware Testing Fixes (2026-03-27)

### Fixed
- **Config save crashes connection** — BLE writes fired in parallel via `Promise.all` caused GATT 133 errors and disconnects. Now writes sequentially with error alert on failure.
- **Servo slider non-functional** — replaced fake View-based slider with `@react-native-community/slider` for real draggable control.

## v0.2.1 — Dependency Cleanup (2026-03-27)

### Security
- Fix 3 vulnerabilities: fast-xml-parser entity expansion, picomatch ReDoS, yaml stack overflow

### Changed
- **react-native-quick-sqlite → @op-engineering/op-sqlite** — actively maintained successor, eliminates C++ build warnings
- Bump react-native-screens to 4.24.x
- Bump react-native-safe-area-context to 5.7.x
- Upgrade @testing-library/react-native to 13.x (built-in Jest matchers)
- Upgrade Prettier to 3.x
- Upgrade TypeScript to 6.x

### Removed
- @testing-library/jest-native (deprecated, replaced by RNTL 13 built-in matchers)
- react-native-quick-sqlite (abandoned, replaced by op-sqlite)

## v0.1.3 — Pre-Phase 2 Patchfix (2026-03-24)

Fixes 15 issues from the v0.1.0 code review. Hardens the data layer, BLE lifecycle, and UI before Phase 2 (Device Tools) begins.

### Fixed
- **SQL injection:** All database queries now use parameterized `?` placeholders instead of string interpolation
- **Migration safety:** Each migration version wrapped in BEGIN/COMMIT with ROLLBACK on failure
- **Foreign keys:** `PRAGMA foreign_keys = ON` enforced at database init
- **Null guard:** Database functions throw descriptive error if called before `setDriver()`
- **BLE listener leaks:** Previous scan/disconnect listeners removed before adding new ones
- **Polling overlap:** Replaced `setInterval` with `setTimeout` loop — next poll waits for current read to complete
- **Async stopScan:** `stopScan()` now awaits the BLE manager promise to prevent race conditions
- **Partial connect cleanup:** BLE connection is disconnected if service discovery or characteristic reads fail
- **Battery read safety:** `readLive()` uses safe wrapper for battery read (no unhandled throw on disconnect)
- **BLE singleton location:** Moved `getBLE()` from ScanScreen to `src/ble/instance.ts`
- **Safe area insets:** Replaced hardcoded `paddingTop: 48` with `useSafeAreaInsets()` on both screens
- **Initial read race:** Await first `readLive()` before starting polling timer
- **Double disconnect navigation:** Guard prevents navigating to Scan twice on disconnect
- **ListEmptyComponent:** Empty state uses FlatList's built-in prop instead of sibling view
- **Battery formatting:** Standardized to `.toFixed(1)` on both DeviceCard and DeviceDetailScreen

### Removed
- Raw BLE read helpers (`readString`, `readUint8`, `readUint16`, `readUint32`) — consolidated into safe wrappers with logging

## v0.1.0 — Scan & Discover (2026-03-20)

First working build. Coded PHY BLE scanning discovers Fluxbot devices on Android.

### Added
- React Native 0.84 project with TypeScript
- BLE scanning via `react-native-ble-manager` with Coded PHY (`phy: 3, legacy: false`)
- Manufacturer data parser — decodes firmware version, battery, cycle count, status flags, mode
- Scan screen with device cards (name, RSSI, FW version, battery, cycle count, mode badge)
- Device detail screen (pre-connect state with connect button — connection flow not yet working)
- Navigation stack (Scan → DeviceDetail)
- Reusable components: DeviceCard, StatusChip, AlertBar, LiveReadingPanel
- SQLite schema with versioned migrations (devices, cycles, samples, readings, connections)
- GATT UUID constants (30 characteristics matching firmware v0.10.x)
- Android manifest with BLE/location permissions
- Jest test setup with BLE mocks
- Android dev setup guide (SETUP.md)

### Decisions
- **`react-native-ble-manager` over `react-native-ble-plx`**: ble-plx's underlying RxAndroidBle2 does not pass `setPhy()` to Android's native scanner, making Coded PHY discovery impossible. ble-manager exposes the `phy` parameter directly.
- **NDK 29.0.14206865**: RN 0.84 template ships with NDK 27.x reference, updated to latest stable.
- **Gradle 8.13**: Downgraded from 9.0.0 — RN's foojay-resolver plugin (v0.5.0) is incompatible with Gradle 9.

### Known Issues
- Connection flow times out (passkey/bonding not yet implemented)
- Live reading polling not yet tested on hardware
- Battery shows "N/A" when firmware doesn't report voltage (byte=0)
- Tests not yet verified (npm install fails from WSL — run from PowerShell)

### Firmware Compatibility
- Requires firmware v0.10.x (M10.2+) with Coded PHY S8 advertising
- 30 GATT characteristics (0x0001–0x001E)
