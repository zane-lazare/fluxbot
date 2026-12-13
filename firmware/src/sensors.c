/* SPDX-License-Identifier: MIT */
/*
 * Fluxbot - Sensors Module
 * CO2 sensor (via abstraction) + BME280 (temp/humidity/pressure)
 * Direct synchronous calls — no workqueue.
 */

#include <zephyr/kernel.h>
#include <zephyr/device.h>
#include <zephyr/drivers/sensor.h>
#include <zephyr/logging/log.h>

#include "sensors.h"
#include "co2_sensor.h"
#include "rtc.h"
#include "power.h"

LOG_MODULE_REGISTER(sensors, LOG_LEVEL_INF);

#define BME280_NODE DT_NODELABEL(bme280)

static const struct device *bme280_dev;
static bool initialized;
static bool co2_awake;
static bool bme280_present;
static bool co2_present;
static uint16_t last_battery_mv;

/*
 * Read BME280 temperature, humidity, and pressure.
 * Temperature: deg C × 100 (e.g., 2350 = 23.50°C)
 * Humidity: % × 100 (e.g., 5000 = 50.00%)
 * Pressure: hPa × 10 (e.g., 10133 = 1013.3 hPa)
 */
static int read_bme280(int16_t *temperature, uint16_t *humidity, uint16_t *pressure)
{
    struct sensor_value val;
    int ret;

    if (!bme280_dev) {
        return -ENODEV;
    }

    ret = sensor_sample_fetch(bme280_dev);
    if (ret) {
        LOG_ERR("BME280 fetch failed: %d", ret);
        return ret;
    }

    ret = sensor_channel_get(bme280_dev, SENSOR_CHAN_AMBIENT_TEMP, &val);
    if (ret) {
        LOG_ERR("BME280 temp read failed: %d", ret);
        return ret;
    }
    *temperature = (int16_t)(val.val1 * 100 + val.val2 / 10000);

    ret = sensor_channel_get(bme280_dev, SENSOR_CHAN_HUMIDITY, &val);
    if (ret) {
        LOG_ERR("BME280 humidity read failed: %d", ret);
        return ret;
    }
    *humidity = (uint16_t)(val.val1 * 100 + val.val2 / 10000);

    ret = sensor_channel_get(bme280_dev, SENSOR_CHAN_PRESS, &val);
    if (ret) {
        LOG_ERR("BME280 pressure read failed: %d", ret);
        return ret;
    }
    /* Zephyr: kPa. Convert to hPa×10: 1 kPa = 10 hPa */
    *pressure = (uint16_t)(val.val1 * 100 + val.val2 / 10000);

    return 0;
}

/*
 * Bring the BME280 up if it is not ready. The node carries
 * zephyr,deferred-init, so the kernel does not init it at boot: the first
 * call here does, and every later call (each cycle start through
 * sensors_init_minimal(), and BLE mode through sensors_init_deferred())
 * retries a sensor which failed, e.g. one which was not answering at boot.
 * Zephyr marks a device initialized even when its init fails, so
 * device_init() would return -EALREADY; clear that state to run the
 * driver's init again.
 */
static void bme280_try_init(void)
{
    const struct device *dev = DEVICE_DT_GET(BME280_NODE);

    if (device_is_ready(dev)) {
        if (!bme280_present) {
            LOG_INF("BME280 initialized");
        }
        bme280_dev = dev;
        bme280_present = true;
        return;
    }

    if (dev->state->initialized) {
        dev->state->initialized = false;
        dev->state->init_res = 0;
    }
    int ret = device_init(dev);
    if (ret == 0 && device_is_ready(dev)) {
        bme280_dev = dev;
        bme280_present = true;
        LOG_INF("BME280 initialized");
    } else {
        bme280_present = false;
        bme280_dev = NULL;
        LOG_WRN("BME280 not ready (%d) — env samples will be zeroed", ret);
    }
}

int sensors_init_minimal(void)
{
    /* CO2 — independent; a missing sensor is NOT fatal and must not
     * block BME280 init below (the old early-return did exactly that). */
    int ret = co2_sensor_init();
    co2_present = (ret == 0);
    if (co2_present) {
        LOG_INF("CO2 sensor: %s (warmup=%d ms)",
                co2_sensor_name(), co2_sensor_warmup_ms());
        co2_sensor_sleep();
        co2_awake = false;
    } else {
        LOG_WRN("CO2 sensor %s NOT present (%d) @0x6A — CO2 samples will be invalid",
                co2_sensor_name(), ret);
    }

    /* BME280 — independent. */
    bme280_try_init();

    initialized = true;
    return 0;  /* never fail on a missing sensor */
}

int sensors_init_deferred(void)
{
    /* CO2 — independent; absence is not fatal. */
    int ret = co2_sensor_init_start();
    co2_present = (ret == 0);
    if (co2_present) {
        LOG_INF("CO2 sensor: %s (deferred warmup, %d ms)",
                co2_sensor_name(), co2_sensor_warmup_ms());
        /* Sensor is powered on, just warming up — treat as awake so
         * sensors_read_single() skips the (blocking) wake call. The
         * warmup guard in co2_sensor_measure() handles the "not ready
         * yet" case by returning -EAGAIN. */
        co2_awake = true;
    } else {
        LOG_WRN("CO2 sensor %s NOT present (%d) @0x6A — CO2 samples will be invalid",
                co2_sensor_name(), ret);
        co2_awake = false;
    }

    /* BME280 — independent. */
    bme280_try_init();

    initialized = true;
    return 0;
}

bool sensors_bme280_present(void)
{
    return bme280_present;
}

bool sensors_co2_present(void)
{
    return co2_present;
}

int sensors_take_single_sample(struct sample_record *out, uint16_t interval_sec)
{
    if (!initialized) return -ENODEV;

    struct co2_reading co2_reading;
    int ret;

    /* Sleep CO2 between samples if interval >> warmup time */
    uint32_t warmup = co2_sensor_warmup_ms();
    bool sleep_between = (warmup > 0) && ((uint32_t)interval_sec * 1000 > warmup * 3);
    LOG_DBG("CO2 %s (interval=%ds, warmup=%dms)",
            sleep_between ? "sleep/wake" : "staying awake",
            interval_sec, warmup);

    out->timestamp = (uint32_t)rtc_get_timestamp();
    out->flags = SAMPLE_FLAG_VALID;

    /* Wake CO2 sensor if needed */
    if (!co2_awake) {
        co2_sensor_wake();
        co2_awake = true;
    }

    /* CO2 measurement */
    ret = co2_sensor_measure(&co2_reading);
    if (ret || !co2_reading.valid) {
        LOG_ERR("CO2 measure failed: %d", ret);
        out->flags |= SAMPLE_FLAG_CO2_ERROR;
        out->co2_ppm = 0;
    } else {
        out->co2_ppm = co2_reading.co2_ppm;
        if (out->co2_ppm == 0 || out->co2_ppm > 10000) {
            out->flags |= SAMPLE_FLAG_RANGE_ERROR;
        }
    }

    /* Sleep CO2 if interval allows */
    if (sleep_between) {
        co2_sensor_sleep();
        co2_awake = false;
    }

    /* BME280 measurement */
    {
        int16_t temp;
        uint16_t hum, pres;
        ret = read_bme280(&temp, &hum, &pres);
        if (ret) {
            LOG_ERR("BME280 read failed: %d", ret);
            out->flags |= SAMPLE_FLAG_ENV_ERROR;
            out->temperature = 0;
            out->humidity = 0;
            out->pressure = 0;
        } else {
            out->temperature = temp;
            out->humidity = hum;
            out->pressure = pres;
        }
    }

    /* Lid-aware: in the burst the pin reads the hall line, so this gives
     * the last lid-open value. main.c pushes it into the battery ring only
     * when the lid is confirmed open. */
    last_battery_mv = power_get_battery_mv_reported();

    LOG_INF("Sample: CO2=%d ppm, T=%d.%02d C, RH=%d.%02d%%, P=%d.%01d hPa, Bat=%d mV",
            out->co2_ppm,
            out->temperature / 100,
            (out->temperature < 0 ? -out->temperature : out->temperature) % 100,
            out->humidity / 100, out->humidity % 100,
            out->pressure / 10, out->pressure % 10,
            last_battery_mv);

    return 0;
}

uint16_t sensors_last_battery_mv(void)
{
    return last_battery_mv;
}

int sensors_read_single(uint16_t *co2, int16_t *temp, uint16_t *humidity,
                        uint16_t *pressure, uint8_t *flags)
{
    struct co2_reading co2_reading;
    int ret;

    if (!initialized) return -ENODEV;

    *flags = 0;

    co2_sensor_wake();
    co2_awake = true;

    ret = co2_sensor_measure(&co2_reading);
    if (ret || !co2_reading.valid) {
        LOG_ERR("Live read: CO2 measure failed: %d", ret);
        *flags |= SAMPLE_FLAG_CO2_ERROR;
        *co2 = 0;
    } else {
        *co2 = co2_reading.co2_ppm;
        /* Mirror the sampling path's range check: a live sensor never
         * reads exactly 0, and >10000 ppm is out of the sensor's range. */
        if (*co2 == 0 || *co2 > 10000) {
            *flags |= SAMPLE_FLAG_RANGE_ERROR;
        }
    }

    co2_sensor_sleep();
    co2_awake = false;

    ret = read_bme280(temp, humidity, pressure);
    if (ret) {
        LOG_ERR("Live read: BME280 failed: %d", ret);
        *flags |= SAMPLE_FLAG_ENV_ERROR;
        *temp = 0;
        *humidity = 0;
        *pressure = 0;
    }

    return 0;
}

void sensors_shutdown(void)
{
    if (initialized) {
        if (co2_awake) {
            co2_sensor_sleep();
            co2_awake = false;
        }
        co2_sensor_shutdown();
        initialized = false;
    }
    LOG_INF("Sensors shut down");
}
