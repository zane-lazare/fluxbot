/* SPDX-License-Identifier: MIT */
/*
 * Fluxbot - RTC Module
 * RTC I2C driver with offset-based fast timestamps.
 * Compatible with DS3231 and DS1307 (time registers 0x00-0x06 are identical).
 *
 * Timestamps use an offset approach to avoid I2C reads per sample:
 *   At sync: offset = rtc_time - k_uptime_get()/1000
 *   For timestamps: return k_uptime_get()/1000 + offset
 *
 * Re-synced from RTC at each cycle start and on BLE time sync.
 */

#ifndef FLUXBOT_RTC_H
#define FLUXBOT_RTC_H

#include <stdint.h>
#include <stdbool.h>

/* Forward declaration */
struct fluxbot_config;

/*
 * Initialize RTC and calculate initial time offset.
 * Returns 0 on success, negative errno on failure.
 */
int rtc_init(void);

/* Initialize I2C bus for RTC only (step 1 of split init). */
int rtc_init_i2c(void);

/* Complete RTC initialization (step 2 of split init).
 * Calculates time offset. */
int rtc_init_config(void);

/*
 * Get current Unix timestamp (fast, no I2C).
 * Uses k_uptime + offset calculated at last sync.
 */
int64_t rtc_get_timestamp(void);

/*
 * Re-read RTC and recalculate offset.
 * Call at each cycle start to correct for nRF52840 crystal drift.
 */
void rtc_sync_internal_time(void);

/*
 * Set RTC time from external source (BLE time sync).
 * Also recalculates offset.
 * Returns 0 on success, negative errno on failure.
 */
int rtc_set_time(int64_t unix_timestamp);

/* Earliest RTC time treated as set (2024-01-01 00:00:00 UTC); also the
 * rule for a "set RTC" flag on a stored timestamp. */
#define RTC_MIN_VALID_TIMESTAMP 1704067200LL

/*
 * Check if the RTC time appears valid (after year 2024).
 */
bool rtc_time_valid(void);

/*
 * True if the RTC responds on I2C (1-byte register read ACKs).
 * Presence check for the boot self-test; independent of time validity.
 */
bool rtc_present(void);

#endif /* FLUXBOT_RTC_H */
