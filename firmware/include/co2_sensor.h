/* SPDX-License-Identifier: MIT */
/*
 * Fluxbot - CO2 Sensor Abstraction
 * Interface between the sampling layer and the CO2 driver. The only
 * backend is the Senseair Sunrise over I2C (co2_sunrise.c, selected by
 * CONFIG_FLUXBOT_CO2_SUNRISE).
 *
 * Power lifecycle (managed by the sampling orchestration layer):
 *
 *   co2_sensor_init()   - called once at boot
 *   co2_sensor_wake()   - called before first measurement or when resuming
 *   co2_sensor_measure()- called for each sample (sensor must be awake)
 *   co2_sensor_sleep()  - called when no measurements needed for a while
 *   co2_sensor_shutdown()- called before system power-off
 *
 * The orchestration layer decides when to sleep/wake based on the
 * interval between samples vs. the sensor's warmup time. Short
 * intervals (e.g., 6s burst) may skip sleep; long intervals (e.g.,
 * 60s baseline) will sleep between samples to save power.
 */

#ifndef FLUXBOT_CO2_SENSOR_H
#define FLUXBOT_CO2_SENSOR_H

#include <stdint.h>
#include <stdbool.h>

/*
 * CO2 measurement result
 */
struct co2_reading {
    uint16_t co2_ppm;       /* 0-10000+ ppm */
    bool valid;             /* true if measurement succeeded */
};

/*
 * Initialize the CO2 sensor hardware.
 * Called once at boot. Configures interface, does initial warmup.
 * Sensor is left in the awake state after init.
 * Returns 0 on success, negative errno on failure.
 */
int co2_sensor_init(void);

/*
 * Begin non-blocking sensor initialization.
 * Configures interface, powers on the sensor, and returns immediately.
 * The sensor is NOT ready for measurements until co2_sensor_is_ready()
 * returns true (after the warmup period elapses).
 *
 * Use co2_sensor_init() for blocking init at boot.
 * Use co2_sensor_init_start() + co2_sensor_is_ready() for deferred
 * init during BLE mode where responsiveness is required.
 *
 * Returns 0 on success, negative errno on failure.
 */
int co2_sensor_init_start(void);

/*
 * Check if the sensor warmup period has elapsed after init_start().
 * The first call after the warmup elapses runs a communication test
 * to finalize initialization. Returns true if the sensor is ready
 * for measurements, false if still warming up or comm test failed.
 */
bool co2_sensor_is_ready(void);

/*
 * Take a single CO2 measurement.
 * Sensor must be in the awake state (via init or wake).
 * Blocks until measurement is complete.
 *
 * Returns 0 on success, negative errno on failure.
 * On failure, reading->valid is set to false.
 */
int co2_sensor_measure(struct co2_reading *reading);

/*
 * Put sensor into lowest power state.
 * A no-op on the Sunrise (continuous mode, ~24 uA); EN-pin gating is
 * a hardware option, not driven here.
 *
 * Returns 0 on success, negative errno on failure.
 */
int co2_sensor_sleep(void);

/*
 * Wake sensor from sleep and wait for it to be ready.
 * Blocks for the warmup period. After return, sensor is ready
 * for co2_sensor_measure().
 *
 * Returns 0 on success, negative errno on failure.
 */
int co2_sensor_wake(void);

/*
 * Get sensor warmup time in milliseconds.
 * This is how long co2_sensor_wake() blocks before the sensor
 * is ready for measurements. Used by the orchestration layer to
 * decide whether sleeping between samples is worthwhile. The Sunrise
 * reports 0 (no warmup), which keeps it always awake.
 */
uint32_t co2_sensor_warmup_ms(void);

/*
 * Shut down sensor completely.
 * Called before system shutdown. Sensor will need co2_sensor_init()
 * again to resume.
 */
void co2_sensor_shutdown(void);

/*
 * Calibration kinds for co2_sensor_calibrate(). Zero cal and target cal are
 * deliberately absent: target cal needs ABC, which stays off.
 */
enum co2_cal_kind {
    CO2_CAL_BACKGROUND,       /* fresh air = 400 ppm (Sunrise 0x7C06) */
    CO2_CAL_FACTORY_RESTORE,  /* undo any field calibration (Sunrise 0x7C02) */
};

/*
 * Run one calibration and wait for the sensor to confirm it.
 * BLOCKS for up to ~45 s (the Sunrise applies the command at its next
 * 16 s measurement) and feeds the watchdog while it waits, so call it only
 * from the main thread, the single sensor owner. Never call it from a GATT
 * callback or a workqueue. A background calibration needs the sensor in
 * clean outdoor air.
 *
 * Returns 0 once the sensor's Calibration Status confirms the operation;
 * -ENODEV if the sensor is not initialized; -EINVAL for a bad kind or an ABC
 * Target other than 400 ppm; -ETIMEDOUT if no confirmation arrived; another
 * negative errno on an I2C failure. Every failure is logged with its reason.
 */
int co2_sensor_calibrate(enum co2_cal_kind kind);

/* "background cal" / "factory restore", for logs. */
const char *co2_sensor_cal_kind_name(enum co2_cal_kind kind);

/*
 * Get human-readable sensor name (for logging).
 */
const char *co2_sensor_name(void);

#endif /* FLUXBOT_CO2_SENSOR_H */
