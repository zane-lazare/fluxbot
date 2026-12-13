/* SPDX-License-Identifier: MIT */
/*
 * Fluxbot - Data-loss alarm and data-file marker
 *
 * Sticky record of storage trouble, kept in the settings store (NVS) so it
 * survives resets. Flags are raised by the storage module and clear only when
 * the app acknowledges them. The same store holds the identity of the
 * last data file the firmware saw, so a reset can tell a fresh card from a
 * data file that went missing or corrupt.
 */

#ifndef FLUXBOT_ALARM_H
#define FLUXBOT_ALARM_H

#include <stdbool.h>
#include <stdint.h>
#include <zephyr/sys/util.h>

/* Alarm flags (advert mfg_data[11] and the Alarm characteristic) */
#define ALARM_SD_FAULT        BIT(0)  /* a write, read-back or presence check failed */
#define ALARM_DATA_FILE_LOST  BIT(1)  /* a known data file was missing or corrupt at open */
#define ALARM_CYCLES_DROPPED  BIT(2)  /* cycles were lost before reaching the card */
#define ALARM_FILE_NOT_V3     BIT(3)  /* data file refused: not format v3, or another unit's file which could not be renamed aside */

/* Ceiling for data file created times, 2100-01-01 UTC (the RTC's year
 * register stops at 2099). A header above it does not raise flux/dfmax, so
 * a corrupt adopted header cannot push the next file's created time past
 * UINT32_MAX. */
#define DF_CREATED_TS_MAX     4102444800U

/*
 * Load the alarm and marker from the settings store. Call once at boot,
 * before the first storage operation. Returns 0 or a negative errno; on
 * failure the module runs with an empty alarm and no marker.
 */
int alarm_init(void);

/* Raise flags. Records the RTC time if no flag was set before. Persists only
 * when the stored state changes. Safe from any thread. */
void alarm_raise(uint8_t flags);

/* Count n cycles that never reached the card and raise ALARM_CYCLES_DROPPED. */
void alarm_cycles_lost(uint32_t n);

/* Clear all flags, the lost-cycle count and the first-alarm time. */
void alarm_ack(void);

uint8_t  alarm_flags(void);
uint32_t alarm_lost_cycles(void);
uint32_t alarm_first_ts(void);   /* 0 when no alarm is set */

/*
 * Data-file marker: identity (created_timestamp, device_id_hash) of the last
 * data file the firmware created or opened. get returns false when no file
 * has been seen on this device.
 */
bool alarm_marker_get(uint32_t *created_ts, uint32_t *id_hash);
void alarm_marker_set(uint32_t created_ts, uint32_t id_hash);

/* Highest created_timestamp of any data file this unit created or adopted
 * (0 when none), kept across marker clears; alarm_marker_set() raises it. A
 * new data file is stamped above it, so (writer, created_timestamp) never
 * repeats for one unit. */
uint32_t alarm_df_max(void);
void alarm_marker_clear(void);

/*
 * Measurement-settings marker (NVS flux/smark): the hash of the settings in
 * force and the start time of the first cycle run under them. A new hash is
 * recorded with the time pending; the next cycle start fills it in.
 * Callers record a hash only from a config loaded from the card (or saved
 * to it), never from defaults after a failed load.
 */
#define SMARK_SINCE_VALID  BIT(0)
#define SMARK_SINCE_RTC    BIT(1)

/* Record hash; no-op (no flash write) when it equals the recorded one. */
void alarm_smark_note(uint32_t hash);
/* At a new cycle's start: fill a pending time with start_ts. */
void alarm_smark_cycle_start(uint32_t start_ts, bool rtc_valid);
/* false when no hash has been recorded. Safe from the BT RX thread. */
bool alarm_smark_get(uint32_t *hash, uint32_t *since, uint8_t *flags);

/*
 * The unit's own chamber geometry (NVS flux/unit), which survives card
 * swaps. Written only over 0x001A/0x001B (and the bench shell), never from
 * config.txt. Each field is held on its own: UNIT_GEOM_VOLUME and
 * UNIT_GEOM_AREA in *set say which ones the unit has.
 */
#define UNIT_GEOM_VOLUME   BIT(0)
#define UNIT_GEOM_AREA     BIT(1)

/* Safe from the BT RX thread. Values are 0 where the bit is clear. */
void unit_geometry_get(uint16_t *volume_ml, uint16_t *area_cm2, uint8_t *set);
/* field is UNIT_GEOM_VOLUME or UNIT_GEOM_AREA; the caller range-checks.
 * No flash write when the field already holds value. 0 or a settings
 * error. */
int unit_geometry_set(uint8_t field, uint16_t value);
/* Forget both fields (bench shell). 0 or a settings error. */
int unit_geometry_clear(void);

#endif /* FLUXBOT_ALARM_H */
