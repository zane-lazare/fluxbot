/* SPDX-License-Identifier: MIT */
/*
 * Fluxbot - CO2 calibration record
 *
 * Every background calibration or factory restore leaves two records: the
 * latest one in the settings store (survives a card swap and is read over
 * BLE, characteristic 0x002B) and one line appended to CALLOG.CSV on the SD
 * card next to fluxbot.dat (the full history, for a PC).
 */

#ifndef FLUXBOT_CAL_LOG_H
#define FLUXBOT_CAL_LOG_H

#include <stdbool.h>
#include <stdint.h>
#include <zephyr/sys/util.h>

/* Record layout version; 0 in a read means "no calibration recorded". */
#define CAL_RECORD_VERSION      1

/* kind: the 0x001C command byte that started it */
#define CAL_KIND_BACKGROUND     0x01
#define CAL_KIND_FACTORY        0x02

/* flags */
#define CAL_FLAG_BEFORE_VALID   BIT(0)  /* co2_before is a valid reading */
#define CAL_FLAG_AFTER_VALID    BIT(1)  /* co2_after is a valid reading */
#define CAL_FLAG_ENV_VALID      BIT(2)  /* pressure and temperature valid */
#define CAL_FLAG_RTC_VALID      BIT(3)  /* timestamp from a set RTC */

/*
 * The latest calibration, as stored and as served on 0x002B
 * (CAL_RECORD_SIZE bytes, little-endian, packed).
 */
struct cal_record {
    uint8_t  version;        /* CAL_RECORD_VERSION, 0 = none */
    uint8_t  kind;           /* CAL_KIND_* */
    uint8_t  result;         /* 0x001C outcome: 2 background OK, 3 failed,
                              * 4 factory restored */
    uint8_t  flags;          /* CAL_FLAG_* */
    uint32_t timestamp;      /* RTC epoch seconds at the start */
    uint16_t co2_before;     /* ppm, reading just before the command */
    uint16_t co2_after;      /* ppm, reading just after it completed */
    uint16_t pressure;       /* hPa x 10 (BME280), taken with co2_before */
    int16_t  temperature;    /* degC x 100 (BME280), taken with co2_before */
    uint8_t  fw_major;
    uint8_t  fw_minor;
    uint8_t  fw_patch;
} __packed;

#define CAL_RECORD_SIZE 19

/* The record loads with ble_service_init()'s settings_load() through a
 * static settings handler ("fcal"); no init call is needed. */

/* Copy of the latest record (version 0 if none). */
void cal_log_get(struct cal_record *out);

/*
 * Store a finished calibration: saves the latest record to the settings
 * store and appends one line to CALLOG.CSV through the storage thread.
 * Call from the main thread (the sensor owner). Returns 0, or the first
 * error (the record is kept in RAM either way).
 */
int cal_log_store(const struct cal_record *rec);

#endif /* FLUXBOT_CAL_LOG_H */
