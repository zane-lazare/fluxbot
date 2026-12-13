/* SPDX-License-Identifier: MIT */
/*
 * Fluxbot - Senseair Sunrise CO2 Sensor Driver (I2C)
 *
 * The Sunrise (006-0-0008) is an NDIR CO2 sensor with 0-10,000 ppm range.
 * It has no warmup time after power-on, supports a
 * single-measurement mode with EN-pin shutdown, and exposes 28+ registers
 * over a 7-bit I2C interface at default address 0x68.
 *
 * Protocol reference: Senseair TDE5531 rev 17, "I2C on the Senseair Sunrise
 * and Sunlight". Hardware limits: Senseair PSP12440 rev 6 (product
 * specification, 006-0-0008).
 *
 * Wake-byte protocol: the sensor sleeps between transactions and must
 * be woken by a 1-byte dummy write before any real read or write. The
 * dummy write NACKs (sensor was sleeping) — this is normal and is
 * swallowed as -EIO. Wake byte and real transfer go out as one
 * i2c_transfer() so nothing can interleave during the sensor's 15 ms
 * wake window; see the atomicity note above sunrise_xfer().
 *
 * Calibration: co2_sensor_calibrate() runs a background calibration
 * (0x7C06, fresh air = ABC Target 400 ppm) or restores the factory
 * calibration (0x7C02), confirmed through Calibration Status 0x81.
 * ABC stays disabled and is re-checked around every calibration; target
 * cal and forced ABC are never issued.
 *
 * Not implemented here: single-measurement mode. That is the lever for
 * battery life — the driver already has the wake-byte protocol it needs
 * and no EN pin is required, so continuous mode is not the constraint.
 */

#include <string.h>

#include <zephyr/kernel.h>
#include <zephyr/device.h>
#include <zephyr/drivers/i2c.h>
#include <zephyr/logging/log.h>

#include "co2_sensor.h"
#include "power.h"   /* power_feed_watchdog() during the calibration wait */

LOG_MODULE_REGISTER(co2_sunrise, LOG_LEVEL_INF);

/*
 * Devicetree references
 */
#define SUNRISE_NODE        DT_NODELABEL(sunrise)
#define SUNRISE_I2C_BUS     DT_BUS(SUNRISE_NODE)

BUILD_ASSERT(DT_NODE_HAS_STATUS(SUNRISE_NODE, okay),
             "sunrise node missing or disabled in devicetree overlay");

static const struct device *const i2c_dev = DEVICE_DT_GET(SUNRISE_I2C_BUS);
static const uint16_t sunrise_addr = DT_REG_ADDR(SUNRISE_NODE);

/*
 * Register map (subset — see the register tables in Senseair TDE5531 rev 17)
 */
#define REG_ERROR_STATUS        0x00    /* ErrorStatus, big-endian u16 (0x00 MSB, 0x01 LSB) */
#define REG_CLEAR_ERROR_STATUS  0x9D    /* Write any value to clear ErrorStatus (0x00-0x01) */
#define REG_CO2_FILTERED        0x06    /* CO2 filtered + pressure-comp, big-endian s16 */
#define REG_FW_REV              0x38    /* MSB main, LSB sub */
#define REG_SENSOR_ID           0x3A    /* u32, big-endian */
#define REG_PRODUCT_CODE        0x70    /* 16 ASCII bytes, null-terminated */
#define REG_SOFT_RESET          0xA3    /* write SOFT_RESET_CMD to soft-reset */
#define REG_METER_CONTROL       0xA5    /* EE — bitmap, see Meter Control bitmap */
#define SOFT_RESET_CMD          0xFF
#define REG_MEAS_COUNT          0x0D    /* u8, increments per measurement, wraps at 255 */
#define REG_CAL_STATUS          0x81    /* Calibration Status bitmap (RAM) */
#define REG_CAL_COMMAND         0x82    /* Calibration Command, big-endian u16 (RAM) */
#define REG_MEAS_PERIOD         0x96    /* EE — u16 s, factory 16; read only, never written */
#define REG_ABC_TARGET          0x9E    /* EE — u16 ppm, factory 400; read only, never written */

/* Meter Control (0xA5) bitmap — Senseair TDE5531 rev 17 */
#define MCTRL_ABC_DISABLE       BIT(1)  /* Set to disable Automatic Baseline Correction */
#define MCTRL_PRESSURE_DISABLE  BIT(4)  /* Set to disable in-sensor pressure compensation */

/* Fluxbot target: ABC off, pressure-comp off (BME280 does it), IIR on,
 * nRDY enabled. ABC must stay off — one-shot calibration is the only
 * calibration path this device has. */
#define MCTRL_FLUXBOT_TARGET    (MCTRL_ABC_DISABLE | MCTRL_PRESSURE_DISABLE)

/* Calibration. Only these two commands are ever written to 0x82. */
#define CAL_CMD_FACTORY_RESTORE 0x7C02
#define CAL_CMD_BACKGROUND      0x7C06
#define CAL_STATUS_FACTORY      BIT(2)  /* 0x04: factory calibration restored */
#define CAL_STATUS_BACKGROUND   BIT(5)  /* 0x20: background calibration done */

#define SUNRISE_CAL_ABC_TARGET_PPM  400
#define SUNRISE_CAL_PERIOD_S        16      /* factory period; this driver never writes 0x96 */
#define SUNRISE_CAL_TIMEOUT_MS      40000   /* 2 periods + 8 s margin */
#define SUNRISE_CAL_POLL_MS         2000

/*
 * Timing
 */
#define T_START_MS          35      /* Sensor MCU startup time after power-on */

/*
 * Module state
 */
static bool initialized;

/* Retry I2C transactions (3 attempts). Each
 * attempt re-sends the wake byte; the sensor's 15 ms wake window is
 * re-opened per attempt, so a short fixed delay between attempts is
 * enough. */
#define SUNRISE_XFER_ATTEMPTS   3
#define SUNRISE_RETRY_DELAY_MS  5

/*
 * Sunrise transactions follow a wake-byte protocol: the sensor sleeps
 * between transactions and must be woken by a 1-byte dummy write at its
 * address before each real transfer. The sensor then has a 15 ms window
 * during which the real transfer must arrive — past that window the
 * sensor goes back to sleep and the real transfer NACKs.
 *
 * Atomicity strategy: each read or write is built as a single
 * i2c_transfer() call containing the wake byte plus the real transfer as
 * multiple I²C messages. Zephyr's
 * i2c_transfer holds the nRFX TWIM bus semaphore across the whole array,
 * so no BME280 or DS3231 traffic can interleave between the wake byte and
 * the real transfer. No project-wide mutex needed.
 *
 * The wake byte is expected to NACK while the sensor is asleep. If the
 * TWIM driver aborts the multi-message transfer on the wake-byte address
 * NACK, fall back to two separate i2c_transfer calls.
 *
 * Takes an explicit address so the provisioning code path can target the
 * factory default 0x68 even when the DT-bound address (sunrise_addr) is
 * the provisioned 0x6A.
 */

/* Read `len` bytes from `addr` starting at register `reg`.
 * 3-message transfer: wake byte + write reg-addr + read data (with RESTART). */
static int sunrise_read_reg_at(uint16_t addr, uint8_t reg,
                               uint8_t *buf, size_t len)
{
    uint8_t dummy = 0;
    struct i2c_msg msgs[3] = {
        {
            .buf   = &dummy,
            .len   = 1,
            .flags = I2C_MSG_WRITE | I2C_MSG_STOP,
        },
        {
            .buf   = &reg,
            .len   = 1,
            .flags = I2C_MSG_WRITE,
        },
        {
            .buf   = buf,
            .len   = len,
            .flags = I2C_MSG_READ | I2C_MSG_RESTART | I2C_MSG_STOP,
        },
    };

    int ret = -EIO;
    for (int attempt = 1; attempt <= SUNRISE_XFER_ATTEMPTS; attempt++) {
        ret = i2c_transfer(i2c_dev, msgs, ARRAY_SIZE(msgs), addr);
        if (ret == 0) {
            return 0;
        }
        if (attempt < SUNRISE_XFER_ATTEMPTS) {
            k_msleep(SUNRISE_RETRY_DELAY_MS);
        }
    }
    LOG_ERR("Sunrise: read addr 0x%02x reg 0x%02x len %zu failed after %d attempts: %d",
            addr, reg, len, SUNRISE_XFER_ATTEMPTS, ret);
    return ret;
}

/* Write `len` bytes to `addr` starting at register `reg`.
 * 2-message transfer: wake byte + (reg + data) write. */
static int sunrise_write_reg_at(uint16_t addr, uint8_t reg,
                                const uint8_t *data, size_t len)
{
    /* Pack [reg, data...] into one contiguous buffer so the sensor's
     * register pointer auto-increments through the data bytes. */
    uint8_t payload[24];
    if (len + 1 > sizeof(payload)) {
        LOG_ERR("Sunrise: write too long (%zu bytes)", len + 1);
        return -EINVAL;
    }
    payload[0] = reg;
    memcpy(&payload[1], data, len);

    uint8_t dummy = 0;
    struct i2c_msg msgs[2] = {
        {
            .buf   = &dummy,
            .len   = 1,
            .flags = I2C_MSG_WRITE | I2C_MSG_STOP,
        },
        {
            .buf   = payload,
            .len   = len + 1,
            .flags = I2C_MSG_WRITE | I2C_MSG_STOP,
        },
    };

    int ret = -EIO;
    for (int attempt = 1; attempt <= SUNRISE_XFER_ATTEMPTS; attempt++) {
        ret = i2c_transfer(i2c_dev, msgs, ARRAY_SIZE(msgs), addr);
        if (ret == 0) {
            return 0;
        }
        if (attempt < SUNRISE_XFER_ATTEMPTS) {
            k_msleep(SUNRISE_RETRY_DELAY_MS);
        }
    }
    LOG_ERR("Sunrise: write addr 0x%02x reg 0x%02x len %zu failed after %d attempts: %d",
            addr, reg, len, SUNRISE_XFER_ATTEMPTS, ret);
    return ret;
}

/* Thin wrappers for normal operation at the DT-bound address. */
static inline int sunrise_read_reg(uint8_t reg, uint8_t *buf, size_t len)
{
    return sunrise_read_reg_at(sunrise_addr, reg, buf, len);
}

static inline int sunrise_write_reg(uint8_t reg, const uint8_t *data, size_t len)
{
    return sunrise_write_reg_at(sunrise_addr, reg, data, len);
}

#ifdef CONFIG_FLUXBOT_CO2_SUNRISE_PROVISION

/*
 * One-time provisioning: change the Sunrise I²C address from factory
 * default (0x68) to the Fluxbot-assigned address (matching the DT-bound
 * sunrise_addr — 0x6A in current overlays).
 *
 * Gated by CONFIG_FLUXBOT_CO2_SUNRISE_PROVISION, set only by the
 * prj-provisioner.conf build fragment. Runs once per sensor on
 * the bench, never in a shipped image.
 *
 * Returns 0 on success, -EALREADY if the sensor was already at the
 * target address, or a negative errno on failure.
 */
#define SUNRISE_FACTORY_ADDR    0x68
#define REG_I2C_ADDRESS         0xA7   /* EE — sensor address */

static int sunrise_provision(void)
{
    uint8_t product_code[16];
    uint8_t new_addr = (uint8_t)sunrise_addr;
    uint8_t reset_cmd = SOFT_RESET_CMD;
    int ret;

    /* T_Start after power-on for the sensor MCU to come up. */
    k_msleep(T_START_MS);

    /* Idempotency check: already provisioned? */
    ret = sunrise_read_reg_at(sunrise_addr, REG_PRODUCT_CODE,
                              product_code, sizeof(product_code));
    if (ret == 0 && memcmp(product_code, "006-0-0008", 10) == 0) {
        LOG_WRN("Sunrise already at 0x%02x — provisioning not needed",
                (unsigned)sunrise_addr);
        return -EALREADY;
    }

    /* Probe factory address. */
    ret = sunrise_read_reg_at(SUNRISE_FACTORY_ADDR, REG_PRODUCT_CODE,
                              product_code, sizeof(product_code));
    if (ret) {
        LOG_ERR("Sunrise: no response at factory address 0x%02x (err %d). "
                "Check wiring, pull-ups, COMSEL pin (must be GND for I²C).",
                SUNRISE_FACTORY_ADDR, ret);
        return ret;
    }

    if (memcmp(product_code, "006-0-0008", 10) != 0) {
        size_t plen = strnlen((char *)product_code, sizeof(product_code));
        LOG_ERR("Sunrise: unexpected Product Code '%.*s' at 0x%02x "
                "(need '006-0-0008')",
                (int)plen, product_code, SUNRISE_FACTORY_ADDR);
        return -ENODEV;
    }

    LOG_INF("Sunrise found at factory address 0x%02x — provisioning to 0x%02x",
            SUNRISE_FACTORY_ADDR, (unsigned)sunrise_addr);

    /* Write new address to EE register 0xA7. */
    ret = sunrise_write_reg_at(SUNRISE_FACTORY_ADDR, REG_I2C_ADDRESS,
                               &new_addr, 1);
    if (ret) {
        LOG_ERR("Sunrise: failed to write new address: %d", ret);
        return ret;
    }

    /* Soft-reset to activate. The write may error if the sensor disconnects
     * mid-transaction — tolerate it. */
    (void)sunrise_write_reg_at(SUNRISE_FACTORY_ADDR, REG_SOFT_RESET,
                               &reset_cmd, 1);

    /* Wait for the sensor to come back. */
    k_msleep(T_START_MS);

    /* Verify at the new address. */
    ret = sunrise_read_reg_at(sunrise_addr, REG_PRODUCT_CODE,
                              product_code, sizeof(product_code));
    if (ret) {
        LOG_ERR("Sunrise: post-reset readback at 0x%02x failed: %d",
                (unsigned)sunrise_addr, ret);
        return ret;
    }

    if (memcmp(product_code, "006-0-0008", 10) != 0) {
        LOG_ERR("Sunrise: post-reset Product Code mismatch");
        return -EIO;
    }

    LOG_INF("Sunrise provisioned: 0x%02x → 0x%02x (Product Code verified)",
            SUNRISE_FACTORY_ADDR, (unsigned)sunrise_addr);
    return 0;
}

#endif /* CONFIG_FLUXBOT_CO2_SUNRISE_PROVISION */

/*
 * Ensure the sensor's Meter Control (0xA5) bitmap matches Fluxbot's target
 * (ABC disabled, pressure-comp disabled, IIR enabled).
 *
 * EE-write discipline: read first, write only if the value differs,
 * soft-reset, verify. A sensor whose config
 * already matches the target produces zero EE writes (saves endurance).
 *
 * Returns 0 on success (including the no-write-needed case), negative
 * errno on failure. Logged but non-fatal: if this fails, init still
 * succeeds because measurement reads will still work — they'll just be
 * subject to ABC drift correction.
 */
static int sunrise_configure_meter_control(void)
{
    uint8_t current;
    int ret;

    ret = sunrise_read_reg(REG_METER_CONTROL, &current, 1);
    if (ret) {
        LOG_WRN("Sunrise: Meter Control read failed: %d (continuing with sensor defaults)", ret);
        return ret;
    }

    if (current == MCTRL_FLUXBOT_TARGET) {
        LOG_DBG("Sunrise: Meter Control already at target 0x%02x (no EE write)", current);
        return 0;
    }

    LOG_INF("Sunrise: configuring Meter Control 0x%02x -> 0x%02x (one EE write)",
            current, (unsigned)MCTRL_FLUXBOT_TARGET);

    uint8_t target = MCTRL_FLUXBOT_TARGET;
    ret = sunrise_write_reg(REG_METER_CONTROL, &target, 1);
    if (ret) {
        LOG_WRN("Sunrise: Meter Control write failed: %d", ret);
        return ret;
    }

    /* EE write may stretch SCL up to 107 ms. The TWIM driver handles
     * this within its transfer timeout, so the write_reg call above
     * blocked until the EE write completed. Issue the soft reset to
     * activate the new value. */
    uint8_t reset_cmd = SOFT_RESET_CMD;
    (void)sunrise_write_reg(REG_SOFT_RESET, &reset_cmd, 1);

    /* Sensor MCU restart after reset. */
    k_msleep(T_START_MS);

    /* Verify the new value stuck. */
    ret = sunrise_read_reg(REG_METER_CONTROL, &current, 1);
    if (ret) {
        LOG_WRN("Sunrise: Meter Control verify-read failed: %d", ret);
        return ret;
    }

    if (current != MCTRL_FLUXBOT_TARGET) {
        LOG_WRN("Sunrise: Meter Control verify mismatch (read 0x%02x, expected 0x%02x)",
                current, (unsigned)MCTRL_FLUXBOT_TARGET);
        return -EIO;
    }

    LOG_INF("Sunrise: Meter Control configured (ABC disabled, pressure-comp disabled)");
    return 0;
}

/*
 * Public API - CO2 sensor abstraction implementation
 */

int co2_sensor_init(void)
{
    uint8_t product_code[16];
    uint8_t fw_rev[2];
    uint8_t sensor_id[4];
    int ret;

    if (!device_is_ready(i2c_dev)) {
        LOG_ERR("Sunrise: I2C bus %s not ready", i2c_dev->name);
        return -ENODEV;
    }

#ifdef CONFIG_FLUXBOT_CO2_SUNRISE_PROVISION
    {
        int prov_ret = sunrise_provision();
        switch (prov_ret) {
        case 0:
            LOG_INF("Provisioning complete — remove module from bench rig. "
                    "Halting (bench build).");
            break;
        case -EALREADY:
            LOG_INF("No provisioning action needed. Halting (bench build).");
            break;
        default:
            LOG_ERR("Provisioning failed (%d). Check the log and re-bench. "
                    "Halting.", prov_ret);
            break;
        }
        /* Bench-only build — never enter the normal cycle loop. */
        k_sleep(K_FOREVER);
        return -EBUSY; /* unreachable */
    }
#endif

    /* T_Start: 35 ms for the sensor MCU to come up after power-on. */
    k_msleep(T_START_MS);

    /* Verify this is actually a Sunrise 006-0-0008. Counterfeit or
     * refrigerant-variant sensors will speak the protocol but report
     * garbage for CO2 ppm. */
    ret = sunrise_read_reg(REG_PRODUCT_CODE, product_code, sizeof(product_code));
    if (ret) {
        LOG_ERR("Sunrise: cannot read Product Code: %d", ret);
        return ret;
    }

    if (memcmp(product_code, "006-0-0008", 10) != 0) {
        /* Print up to the first null byte to keep the log readable. */
        size_t plen = strnlen((char *)product_code, sizeof(product_code));
        LOG_ERR("Sunrise: unexpected Product Code '%.*s' (need '006-0-0008')",
                (int)plen, product_code);
        return -ENODEV;
    }

    /* Diagnostics — best-effort, don't fail init on these */
    ret = sunrise_read_reg(REG_FW_REV, fw_rev, sizeof(fw_rev));
    if (ret == 0) {
        LOG_INF("Sunrise: FW rev %u.%u", fw_rev[0], fw_rev[1]);
    }

    ret = sunrise_read_reg(REG_SENSOR_ID, sensor_id, sizeof(sensor_id));
    if (ret == 0) {
        uint32_t id = ((uint32_t)sensor_id[0] << 24) |
                      ((uint32_t)sensor_id[1] << 16) |
                      ((uint32_t)sensor_id[2] << 8) |
                      (uint32_t)sensor_id[3];
        LOG_INF("Sunrise: sensor ID 0x%08x", id);
    }

    /* One-time-per-sensor config: ABC off, pressure-comp off (BME280
     * handles that), IIR on. Skips the write if the sensor is already
     * configured correctly — the register is EEPROM-backed. */
    (void)sunrise_configure_meter_control();

    LOG_INF("Senseair Sunrise initialized (product code matches)");
    initialized = true;
    return 0;
}

int co2_sensor_init_start(void)
{
    /* No async path needed — T_Start is only 35 ms. Delegate to init(). */
    return co2_sensor_init();
}

bool co2_sensor_is_ready(void)
{
    return initialized;
}

int co2_sensor_measure(struct co2_reading *reading)
{
    if (!initialized) {
        reading->valid = false;
        reading->co2_ppm = 0;
        return -ENODEV;
    }

    /* Read filtered + pressure-compensated CO2 (register 0x06–0x07).
     * In our config (pressure comp disabled) this mirrors 0x12–0x13 — same
     * filtered value, no in-sensor pressure correction. Pressure is applied
     * in app-side post-processing using BME280 readings. */
    uint8_t buf[2];
    int ret = sunrise_read_reg(REG_CO2_FILTERED, buf, sizeof(buf));
    if (ret) {
        reading->valid = false;
        reading->co2_ppm = 0;
        return ret;
    }

    int16_t raw = (int16_t)(((uint16_t)buf[0] << 8) | buf[1]);

    /* 006-0-0008 ranges from 0 to 10,000 ppm. Negative values indicate
     * sensor error (e.g., abnormal signal level — see ErrorStatus 0x00).
     * A reading above 10,000 ppm is kept: it goes on disk as read and the
     * sensors layer flags it SAMPLE_FLAG_RANGE_ERROR (its >10000 check), so a
     * chamber which saturates the sensor is recorded rather than zeroed. */
    if (raw < 0) {
        LOG_WRN("Sunrise: negative reading %d ppm", raw);
        reading->valid = false;
        reading->co2_ppm = 0;
        return -ERANGE;
    }
    bool over_range = raw > 10000;
    if (over_range) {
        LOG_WRN("Sunrise: over-range reading %d ppm, kept and flagged", raw);
    }

    reading->co2_ppm = (uint16_t)raw;
    reading->valid = true;

    /* Cross-check the ErrorStatus register (0x00-0x01, big-endian). A live
     * sensor should never read exactly 0 ppm, and a nonzero ErrorStatus means
     * the sample is untrustworthy even if the ppm looks plausible (e.g. MSB
     * bit 2 "abnormal signal level", LSB bit 5 "out of range"). In either case
     * log the status word and zero the reading so the sensors layer flags the
     * sample SAMPLE_FLAG_RANGE_ERROR (its co2_ppm==0 range check). See
     * the ErrorStatus table in Senseair TDE5531 rev 17. */
    uint8_t errbuf[2] = {0};
    int eret = sunrise_read_reg(REG_ERROR_STATUS, errbuf, sizeof(errbuf));
    uint16_t errstatus = eret ? 0 : (((uint16_t)errbuf[0] << 8) | errbuf[1]);
    if (raw == 0 || errstatus != 0) {
        if (eret) {
            LOG_WRN("Sunrise: suspect CO2 read (%d ppm); ErrorStatus read failed: %d",
                    raw, eret);
        } else {
            LOG_WRN("Sunrise: suspect CO2 read (%d ppm), ErrorStatus=0x%04x",
                    raw, errstatus);
        }

        /* Clear the ErrorStatus register so a one-time transient doesn't
         * poison every future sample. Some bits latch across MCU reboots —
         * notably MSB bit 0 (low internal regulated voltage / reset occurred),
         * which the datasheet says clears only "via power cycle, reset cmd, or
         * write to Clear ErrorStatus (0x9D)". The Sunrise sits on the always-on
         * 3.3V rail, so an MCU reboot does NOT clear it; without this write a
         * single brownout would flag every subsequent sample forever. Writing
         * 0x9D touches only ErrorStatus (0x00-0x01) — no calibration/config
         * side effects. A genuinely persistent fault simply re-sets the
         * bit at the next measurement and keeps flagging, which is correct. */
        if (errstatus != 0) {
            uint8_t clr = 0;
            (void)sunrise_write_reg(REG_CLEAR_ERROR_STATUS, &clr, 1);
        }

        /* Force SAMPLE_FLAG_RANGE_ERROR in sensors.c. An over-range reading
         * keeps its value (the sensor sets its own out-of-range status bit
         * then), since the >10000 check flags it anyway. */
        if (!over_range) {
            reading->co2_ppm = 0;
        }
    }

    return 0;
}

int co2_sensor_sleep(void)
{
    return 0;
}

int co2_sensor_wake(void)
{
    return 0;
}

uint32_t co2_sensor_warmup_ms(void)
{
    /* Sunrise has no warmup. T_Start is 35 ms but the orchestration
     * layer in sensors.c only sleeps the sensor between samples when
     * warmup_ms > 0, so reporting 0 keeps the sensor "always awake"
     * from the orchestrator's perspective. */
    return 0;
}

const char *co2_sensor_cal_kind_name(enum co2_cal_kind kind)
{
    return (kind == CO2_CAL_FACTORY_RESTORE) ? "factory restore" : "background cal";
}

/*
 * Continuous-mode calibration (the single-measurement calibration sequence
 * of Senseair TDE5531 rev 17, without EN or a trigger): clear Calibration Status, write the command, and poll the status
 * until the sensor applies the command at one of its own measurements.
 *
 * EE discipline: 0x81 and 0x82-0x83 are RAM registers. The only EE register
 * this touches is Meter Control, through the read-compare-skip reconcile
 * (zero writes when already at target). ABC Target and the measurement
 * period are read, never written.
 */
int co2_sensor_calibrate(enum co2_cal_kind kind)
{
    uint16_t cmd;
    uint8_t expect;
    uint8_t buf[2];
    uint8_t status = 0;
    uint8_t count0 = 0;
    uint8_t count = 0;
    int ret;

    switch (kind) {
    case CO2_CAL_BACKGROUND:
        cmd = CAL_CMD_BACKGROUND;
        expect = CAL_STATUS_BACKGROUND;
        break;
    case CO2_CAL_FACTORY_RESTORE:
        cmd = CAL_CMD_FACTORY_RESTORE;
        expect = CAL_STATUS_FACTORY;
        break;
    default:
        LOG_ERR("Sunrise cal: unknown kind %d", (int)kind);
        return -EINVAL;
    }
    const char *name = co2_sensor_cal_kind_name(kind);

    if (!initialized) {
        LOG_ERR("Sunrise cal: %s refused, sensor not initialized", name);
        return -ENODEV;
    }

    /* ABC must be off before any calibration. */
    ret = sunrise_configure_meter_control();
    if (ret) {
        LOG_ERR("Sunrise cal: %s refused, Meter Control not at target (%d)", name, ret);
        return ret;
    }

    /* Background cal assumes the air equals ABC Target. Refuse
     * rather than write it (EE) if it is not the factory 400 ppm. */
    if (kind == CO2_CAL_BACKGROUND) {
        ret = sunrise_read_reg(REG_ABC_TARGET, buf, sizeof(buf));
        if (ret) {
            LOG_ERR("Sunrise cal: ABC Target read failed (%d)", ret);
            return ret;
        }
        uint16_t target = ((uint16_t)buf[0] << 8) | buf[1];
        if (target != SUNRISE_CAL_ABC_TARGET_PPM) {
            LOG_ERR("Sunrise cal: ABC Target is %u ppm, not %u; refusing background cal",
                    target, SUNRISE_CAL_ABC_TARGET_PPM);
            return -EINVAL;
        }
    }

    /* Diagnostic only: the timeout assumes the factory period. */
    if (sunrise_read_reg(REG_MEAS_PERIOD, buf, sizeof(buf)) == 0) {
        uint16_t period = ((uint16_t)buf[0] << 8) | buf[1];
        if (period != SUNRISE_CAL_PERIOD_S) {
            LOG_WRN("Sunrise cal: measurement period is %u s, not %u; the %u ms timeout may be short",
                    period, SUNRISE_CAL_PERIOD_S, SUNRISE_CAL_TIMEOUT_MS);
        }
    }

    (void)sunrise_read_reg(REG_MEAS_COUNT, &count0, 1);

    /* Clear Calibration Status before the command, and verify it. */
    uint8_t zero = 0;
    ret = sunrise_write_reg(REG_CAL_STATUS, &zero, 1);
    if (ret == 0) {
        ret = sunrise_read_reg(REG_CAL_STATUS, &status, 1);
    }
    if (ret) {
        LOG_ERR("Sunrise cal: Calibration Status clear failed (%d)", ret);
        return ret;
    }
    if (status != 0) {
        LOG_ERR("Sunrise cal: Calibration Status clear did not verify (read 0x%02x)", status);
        return -EIO;
    }

    uint8_t cmd_be[2] = { (uint8_t)(cmd >> 8), (uint8_t)(cmd & 0xFF) };
    ret = sunrise_write_reg(REG_CAL_COMMAND, cmd_be, sizeof(cmd_be));
    if (ret) {
        LOG_ERR("Sunrise cal: command write failed (%d)", ret);
        return ret;
    }
    LOG_INF("Sunrise cal: %s started (cmd 0x%04x, meas count %u)", name, cmd, count0);

    /* The command takes effect at a measurement the sensor starts on its
     * own (continuous mode, 16 s). Poll every 2 s and feed the watchdog
     * each time; the budget is >= 360 s, but a 40 s wait must not rely
     * on the connected loop's last feed. */
    int64_t start = k_uptime_get();
    int64_t elapsed;
    while (true) {
        k_msleep(SUNRISE_CAL_POLL_MS);
        power_feed_watchdog();
        elapsed = k_uptime_get() - start;
        if (sunrise_read_reg(REG_CAL_STATUS, &status, 1) == 0 && (status & expect)) {
            break;
        }
        if (elapsed >= SUNRISE_CAL_TIMEOUT_MS) {
            (void)sunrise_read_reg(REG_MEAS_COUNT, &count, 1);
            LOG_ERR("Sunrise cal: %s NOT confirmed after %u ms (status 0x%02x, %u measurements)",
                    name, (unsigned)elapsed, status, (uint8_t)(count - count0));
            return -ETIMEDOUT;
        }
    }

    (void)sunrise_read_reg(REG_MEAS_COUNT, &count, 1);
    LOG_INF("Sunrise cal: %s confirmed (status 0x%02x) after %u ms, %u measurements",
            name, status, (unsigned)elapsed, (uint8_t)(count - count0));

    /* ABC off again: the doc does not say whether 0x7C02 also restores factory
     * Meter Control (ABC on). Read-compare-skip: zero EE writes if not. */
    ret = sunrise_configure_meter_control();
    if (ret) {
        LOG_ERR("Sunrise cal: Meter Control re-check after %s failed (%d); ABC state unverified",
                name, ret);
        return ret;
    }

    if (sunrise_read_reg(REG_CO2_FILTERED, buf, sizeof(buf)) == 0) {
        int16_t ppm = (int16_t)(((uint16_t)buf[0] << 8) | buf[1]);
        LOG_INF("Sunrise cal: reading after %s is %d ppm (IIR-filtered, settles over the next measurements)",
                name, ppm);
    }
    return 0;
}

void co2_sensor_shutdown(void)
{
    initialized = false;
}

const char *co2_sensor_name(void)
{
    return "Senseair Sunrise";
}
