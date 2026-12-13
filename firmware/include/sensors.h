/* SPDX-License-Identifier: MIT */
/*
 * Fluxbot - Sensors Module Interface
 * Manages CO2 sensor (via abstraction) and BME280 (temp/humidity/pressure)
 */

#ifndef FLUXBOT_SENSORS_H
#define FLUXBOT_SENSORS_H

#include <stdint.h>
#include <stdbool.h>
#include <zephyr/sys/util.h>    /* BIT() */

/*
 * Sample record (13 bytes)
 * One per measurement point, stored in cycle data.
 */
struct sample_record {
    uint32_t timestamp;     /* Unix timestamp */
    uint16_t co2_ppm;       /* CO2 concentration */
    int16_t  temperature;   /* Temperature × 100 (°C) */
    uint16_t humidity;      /* Relative humidity × 100 (%) */
    uint16_t pressure;      /* Barometric pressure × 10 (hPa) */
    uint8_t  flags;         /* Sample status flags */
} __packed;

/*
 * Sample flags
 */
#define SAMPLE_FLAG_VALID       0x00
#define SAMPLE_FLAG_CO2_ERROR   BIT(0)  /* CO2 sensor communication error */
#define SAMPLE_FLAG_ENV_ERROR   BIT(1)  /* BME280 communication error */
#define SAMPLE_FLAG_RANGE_ERROR BIT(2)  /* CO2 reading out of expected range */
#define SAMPLE_FLAG_BLE_GAP     BIT(3)  /* Sample missed due to BLE interruption */
#define SAMPLE_FLAG_LID_UNEXPECTED BIT(4)  /* Hall reading disagrees with expected phase state */
#define SAMPLE_FLAG_RESET_GAP   BIT(5)  /* Sample missed due to device reset */

/*
 * Maximum samples per phase
 * Upper bounds for static buffer allocation in cycle_data.
 * Baseline: 250 supports up to 125min @ 30s interval
 * Burst: 250 supports up to 20min @ 5s interval
 */
#define MAX_BASELINE_SAMPLES    250
#define MAX_BURST_SAMPLES       250

/*
 * Initialize sensor hardware (minimal — no workqueue).
 * Sets up CO2 UART and BME280 I2C.
 * Returns 0 on success, negative errno on failure.
 */
int sensors_init_minimal(void);

/*
 * Initialize sensor hardware with non-blocking CO2 warmup.
 * UART/GPIO is configured and the sensor is powered on, but the 10s
 * warmup sleep is skipped. Live readings set SAMPLE_FLAG_CO2_ERROR
 * (with co2_ppm=0) until warmup completes. BME280 is initialized normally.
 *
 * Use during BLE mode where main thread responsiveness is required.
 * For blocking init at boot or sampling phases, use sensors_init_minimal().
 *
 * Returns 0 on success, negative errno on failure.
 */
int sensors_init_deferred(void);

/*
 * Sensor presence, valid after a sensors_init_* call. Used by the boot
 * self-test summary and by callers that want to know which channels are live.
 */
bool sensors_bme280_present(void);
bool sensors_co2_present(void);

/*
 * Take a single synchronous sample (CO2 + BME280).
 * Handles CO2 wake/warmup if interval is long enough.
 *
 * Parameters:
 *   out          - destination sample record
 *   interval_sec - sampling interval (determines CO2 sleep behavior)
 *
 * Note: this takes the interval alone, not the whole config — only the
 * interval matters for the CO2 sleep decision.
 *
 * Returns 0 on success, negative errno on failure.
 */
int sensors_take_single_sample(struct sample_record *out, uint16_t interval_sec);

/*
 * Take a single on-demand reading (for BLE live reading).
 * Always wakes and sleeps the CO2 sensor.
 *
 * Per-sensor failures populate flag bits in *flags rather than failing
 * the whole call. On failure, the corresponding output(s) are zeroed.
 *
 * Parameters:
 *   co2, temp, humidity, pressure - output values
 *   flags - SAMPLE_FLAG_CO2_ERROR / SAMPLE_FLAG_ENV_ERROR bits set
 *           per failed sensor (cleared first)
 *
 * Returns 0 on success or partial success.
 *         -ENODEV only if sensors module is not initialised.
 */
int sensors_read_single(uint16_t *co2, int16_t *temp, uint16_t *humidity,
                        uint16_t *pressure, uint8_t *flags);

/*
 * Returns the battery pack voltage (mV) observed during the most recent
 * sensors_take_single_sample() call, or 0 if no sample has been taken
 * since boot. Lets the caller push the value into the median ring without
 * a duplicate ADC read. The value is valid only when the lid was open at
 * read time (baseline phase).
 */
uint16_t sensors_last_battery_mv(void);

/*
 * Shut down all sensors.
 */
void sensors_shutdown(void);

#endif /* FLUXBOT_SENSORS_H */
