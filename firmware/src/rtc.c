/* SPDX-License-Identifier: MIT */
/*
 * Fluxbot - RTC Module
 * RTC I2C driver with offset-based fast timestamps.
 * Compatible with DS3231 and DS1307 (time registers 0x00-0x06 are identical).
 *
 * The RTC is read at boot and at each cycle start. Between reads,
 * timestamps are derived from k_uptime_get() plus an offset, avoiding
 * I2C overhead on every sample.
 *
 * I2C address: 0x68
 * Register layout (shared DS3231/DS1307):
 *   0x00: Seconds (BCD)
 *   0x01: Minutes (BCD)
 *   0x02: Hours (BCD, 24h mode)
 *   0x03: Day of week
 *   0x04: Date (BCD)
 *   0x05: Month/Century (BCD)
 *   0x06: Year (BCD, 00-99)
 */

#include <zephyr/kernel.h>
#include <zephyr/device.h>
#include <zephyr/drivers/i2c.h>
#include <zephyr/logging/log.h>

#include "rtc.h"
#include "config.h"

LOG_MODULE_REGISTER(rtc, LOG_LEVEL_INF);

/*
 * RTC I2C
 */
#define RTC_I2C_ADDR        0x68
#define I2C_NODE            DT_NODELABEL(i2c0)

/*
 * RTC time registers (identical on DS3231 and DS1307)
 */
#define REG_SECONDS         0x00
#define REG_MINUTES         0x01
#define REG_HOURS           0x02
#define REG_DAY             0x03
#define REG_DATE            0x04
#define REG_MONTH           0x05
#define REG_YEAR            0x06
/* Minimum valid timestamp: RTC_MIN_VALID_TIMESTAMP in rtc.h */

/*
 * Module state
 */
static const struct device *i2c_dev;
static bool initialized;
static int64_t time_offset;     /* offset = rtc_time - (uptime / 1000) */

/*
 * BCD conversion helpers
 */
static uint8_t bcd_to_bin(uint8_t bcd)
{
    return (bcd >> 4) * 10 + (bcd & 0x0F);
}

static uint8_t bin_to_bcd(uint8_t bin)
{
    return ((bin / 10) << 4) | (bin % 10);
}

/*
 * Read multiple consecutive registers
 */
static int rtc_read_regs(uint8_t start_reg, uint8_t *buf, size_t len)
{
    return i2c_write_read(i2c_dev, RTC_I2C_ADDR, &start_reg, 1, buf, len);
}

/*
 * Boot presence probe: a 1-byte read of the seconds register. ACK ==
 * the RTC chip is on the bus. Distinct from rtc_time_valid(), which
 * judges whether the *time* is sane.
 */
bool rtc_present(void)
{
    uint8_t sec;
    return rtc_read_regs(REG_SECONDS, &sec, 1) == 0;
}

/*
 * Convert broken-down time to Unix timestamp.
 * Simplified — assumes UTC, valid for 2000–2099.
 */
static int64_t to_unix_time(int year, int month, int day,
                            int hour, int min, int sec)
{
    /* Days from Unix epoch (1970) to start of each month (non-leap year) */
    static const int16_t month_days[] = {
        0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334
    };

    /* Days from 1970 to year */
    int64_t days = 0;
    for (int y = 1970; y < year; y++) {
        days += 365;
        if ((y % 4 == 0 && y % 100 != 0) || y % 400 == 0) {
            days++;
        }
    }

    /* Days within year */
    days += month_days[month - 1] + (day - 1);

    /* Leap day adjustment for current year */
    if (month > 2 && ((year % 4 == 0 && year % 100 != 0) || year % 400 == 0)) {
        days++;
    }

    return days * 86400LL + hour * 3600LL + min * 60LL + sec;
}

/*
 * Convert Unix timestamp to broken-down time.
 * Fills year (full), month (1-12), day (1-31), hour, min, sec.
 */
static void from_unix_time(int64_t ts, int *year, int *month, int *day,
                           int *hour, int *min, int *sec)
{
    static const int mdays[] = { 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31 };

    *sec = ts % 60; ts /= 60;
    *min = ts % 60; ts /= 60;
    *hour = ts % 24; ts /= 24;

    /* ts is now days since epoch */
    int y = 1970;
    while (1) {
        int yd = 365;
        if ((y % 4 == 0 && y % 100 != 0) || y % 400 == 0) {
            yd = 366;
        }
        if (ts < yd) break;
        ts -= yd;
        y++;
    }
    *year = y;

    bool leap = (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
    int m = 0;
    while (m < 12) {
        int md = mdays[m];
        if (m == 1 && leap) md = 29;
        if (ts < md) break;
        ts -= md;
        m++;
    }
    *month = m + 1;
    *day = (int)ts + 1;
}

/*
 * Read current time from RTC.
 * Returns Unix timestamp, or negative errno on failure.
 */
static int64_t rtc_read_time_i2c(void)
{
    uint8_t regs[7];
    int ret;

    ret = rtc_read_regs(REG_SECONDS, regs, 7);
    if (ret) {
        LOG_ERR("RTC read failed: %d", ret);
        return ret;
    }

    int sec   = bcd_to_bin(regs[0] & 0x7F);
    int min   = bcd_to_bin(regs[1] & 0x7F);
    int hour  = bcd_to_bin(regs[2] & 0x3F);  /* 24h mode */
    int day   = bcd_to_bin(regs[4] & 0x3F);
    int month = bcd_to_bin(regs[5] & 0x1F);
    int year  = 2000 + bcd_to_bin(regs[6]);

    /* A blank or corrupt RTC (battery pulled, fresh module) returns
     * fields that index month_days[month - 1] out of bounds in
     * to_unix_time(). Reject instead of computing garbage. */
    if (month < 1 || month > 12 || day < 1 || day > 31 ||
        hour > 23 || min > 59 || sec > 59) {
        LOG_ERR("RTC returned invalid time (m=%d d=%d %02d:%02d:%02d)",
                month, day, hour, min, sec);
        return -EINVAL;
    }

    return to_unix_time(year, month, day, hour, min, sec);
}

/*
 * Write time to RTC.
 */
static int rtc_write_time_i2c(int64_t unix_ts)
{
    int year, month, day, hour, min, sec;
    from_unix_time(unix_ts, &year, &month, &day, &hour, &min, &sec);

    if (year < 2000 || year > 2099) {
        LOG_ERR("Year %d out of range (2000-2099)", year);
        return -EINVAL;
    }

    uint8_t buf[8];
    buf[0] = REG_SECONDS;              /* Start register */
    buf[1] = bin_to_bcd(sec);
    buf[2] = bin_to_bcd(min);
    buf[3] = bin_to_bcd(hour);         /* 24h mode */
    buf[4] = 1;                        /* Day of week (don't care) */
    buf[5] = bin_to_bcd(day);
    buf[6] = bin_to_bcd(month);
    buf[7] = bin_to_bcd(year - 2000);

    return i2c_write(i2c_dev, buf, 8, RTC_I2C_ADDR);
}

/*
 * Calculate offset between RTC and uptime.
 */
static void calculate_offset(void)
{
    int64_t rtc_time = rtc_read_time_i2c();
    if (rtc_time < 0) {
        LOG_ERR("Failed to read RTC for offset calculation");
        return;
    }

    int64_t uptime_sec = k_uptime_get() / 1000;
    time_offset = rtc_time - uptime_sec;

    LOG_INF("RTC offset recalculated: rtc=%lld, uptime=%lld, offset=%lld",
            rtc_time, uptime_sec, time_offset);
}



/*
 * Public API
 */

int rtc_init_i2c(void)
{
    i2c_dev = DEVICE_DT_GET(I2C_NODE);
    if (!device_is_ready(i2c_dev)) {
        LOG_ERR("I2C device not ready");
        return -ENODEV;
    }
    return 0;
}

int rtc_init_config(void)
{
    calculate_offset();
    initialized = true;
    if (!rtc_time_valid()) {
        LOG_WRN("RTC time appears invalid (before 2024), needs sync");
    }
    LOG_INF("RTC initialized, timestamp=%lld", rtc_get_timestamp());
    return 0;
}

int rtc_init(void)
{
    int ret = rtc_init_i2c();
    if (ret) return ret;
    return rtc_init_config();
}

int64_t rtc_get_timestamp(void)
{
    /* Fast path: no I2C, just arithmetic */
    return (k_uptime_get() / 1000) + time_offset;
}

void rtc_sync_internal_time(void)
{
    if (!initialized) return;
    calculate_offset();
}

int rtc_set_time(int64_t unix_timestamp)
{
    if (!initialized) return -ENODEV;

    int ret = rtc_write_time_i2c(unix_timestamp);
    if (ret) {
        LOG_ERR("RTC time write failed: %d", ret);
        return ret;
    }

    calculate_offset();
    LOG_INF("RTC time set to %lld", unix_timestamp);
    return 0;
}

bool rtc_time_valid(void)
{
    return rtc_get_timestamp() >= RTC_MIN_VALID_TIMESTAMP;
}

