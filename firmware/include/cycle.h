/* SPDX-License-Identifier: MIT */
/*
 * Fluxbot - Measurement Cycle Data
 *
 * A cycle is one complete measurement sequence:
 *   1. Baseline phase (lid open, ambient CO2)
 *   2. Burst phase (lid closed, accumulating CO2)
 *
 * In-memory: cycle_data struct with sample arrays
 * On-disk:   serialized binary (see cycle_serialize)
 */

/*
 * On-disk format (v4 — drops the burst-end battery field):
 *   [Cycle header - 13 bytes]
 *       start_timestamp        (uint32, offset 0)
 *       baseline_count         (uint16, offset 4)
 *       burst_count            (uint16, offset 6)
 *       status_flags           (uint8,  offset 8)
 *       ext_flags              (uint8,  offset 9)  -- bit 6 = CYCLE_EXT_FLAG_V4
 *       format_version         (uint8,  offset 10) -- 0x04
 *       battery_mv             (uint16, offset 11)
 *   [Baseline samples - N x 13 bytes]
 *   [Burst samples - M x 13 bytes]
 *   [CRC32 footer - 4 bytes]
 *
 * v2 cycles (10-byte header, no battery fields) and v3 cycles (15-byte header,
 * two battery fields) remain readable via storage.c's version dispatch.
 */

/*
 * Data file (fluxbot.dat) header, format v3 — 24 bytes, followed by cycle
 * records back to back from offset 24:
 *   file_header  magic              (uint32, offset 0)  -- "FLUX"
 *   file_header  format_version     (uint16, offset 4)  -- 3
 *   file_header  firmware_version   (uint16, offset 6)  -- major << 8 | minor of the creating firmware
 *   file_header  device_id_hash     (uint32, offset 8)  -- djb2 of the device_id label at creation
 *   file_header  created_timestamp  (uint32, offset 12) -- RTC epoch s when the file was made
 *   file_header  writer_addr        (uint8[6], offset 16) -- creating unit's BLE static address, LSB first
 *   file_header  header_flags       (uint16, offset 22) -- bit 0 = FILE_HEADER_FLAG_RTC_SET
 *
 * Only v3 files are written to or read. A file with another format_version
 * (the 16-byte v2 header) is refused until it is converted, and so is a v3
 * file whose writer_addr is another unit's.
 */

#ifndef FLUXBOT_CYCLE_H
#define FLUXBOT_CYCLE_H

#include <stdint.h>
#include <stddef.h>
#include "sensors.h"    /* sample_record, MAX_BASELINE_SAMPLES, MAX_BURST_SAMPLES */
#include <zephyr/toolchain.h>

/* Data file header (layout in the comment at the top of this file) */
#define FILE_MAGIC                  0x58554C46  /* "FLUX" */
#define FILE_FORMAT_VERSION         3
#define FILE_HEADER_SIZE_V2         16          /* refused; converted by the bench tool */
#define FILE_HEADER_FLAG_RTC_SET    0x0001      /* created_timestamp came from a set RTC */

struct __packed file_header {
    uint32_t magic;
    uint16_t format_version;
    uint16_t firmware_version;
    uint32_t device_id_hash;
    uint32_t created_timestamp;
    uint8_t  writer_addr[6];
    uint16_t header_flags;
};
BUILD_ASSERT(sizeof(struct file_header) == 24, "data file header v3 is 24 bytes");

/*
 * Cycle status flags (per-cycle, stored in status_flags field)
 */
#define STATUS_LID_CLOSE_FAILED BIT(0)
#define STATUS_LID_OPEN_FAILED  BIT(1)
#define STATUS_SENSOR_ERROR     BIT(2)
#define STATUS_SENSOR_RANGE     BIT(3)
#define STATUS_SD_ERROR         BIT(4)
#define STATUS_RTC_SYNC_NEEDED  BIT(5)
#define STATUS_LOW_BATTERY      BIT(6)
#define STATUS_INCOMPLETE       BIT(7)

/* Extended flags — stored in cycle header reserved byte (offset 9) */
#define CYCLE_EXT_FLAG_TEST     BIT(0)  /* Test cycle, not real measurement */
#define CYCLE_EXT_FLAG_LID_DRIFTED  BIT(1)  /* Sustained lid mismatch during a phase */

#define CYCLE_EXT_FLAG_V4       BIT(6)
#define CYCLE_EXT_FLAG_V3       BIT(7)   /* retained for read-back of legacy cycles */

#define CYCLE_FORMAT_VERSION_V3 0x03
#define CYCLE_FORMAT_VERSION_V4 0x04

/* Consecutive mismatched samples before setting CYCLE_EXT_FLAG_LID_DRIFTED */
#define LID_DRIFT_CONSECUTIVE_BASELINE  5   /* 5 × baseline_interval = ~5 min at 60s */
#define LID_DRIFT_CONSECUTIVE_BURST     3   /* 3 × burst_interval = ~18s at 6s */

/*
 * Cycle header sizes (on-disk).
 * Pre-existing v2/v3 files remain readable; the writer always emits v4.
 */
#define CYCLE_HEADER_SIZE_V2    10
#define CYCLE_HEADER_SIZE_V3    15
#define CYCLE_HEADER_SIZE_V4    13
#define CYCLE_HEADER_SIZE       CYCLE_HEADER_SIZE_V4   /* current writer */

/*
 * Cycle footer size (CRC32)
 */
#define CYCLE_FOOTER_SIZE   4

/*
 * Sample record size (on-disk, must match sizeof(struct sample_record))
 */
#define SAMPLE_RECORD_SIZE  13

/*
 * Estimated max cycle record size on disk.
 * Header(13) + 250 baseline × 13 + 250 burst × 13 + footer(4) = 6517
 * Used by storage.c for buffer sizing.
 */
#define CYCLE_RECORD_SIZE   (CYCLE_HEADER_SIZE                          \
                             + (MAX_BASELINE_SAMPLES * SAMPLE_RECORD_SIZE) \
                             + (MAX_BURST_SAMPLES * SAMPLE_RECORD_SIZE)    \
                             + CYCLE_FOOTER_SIZE)

/*
 * In-memory cycle data.
 * Populated during sampling, serialized to disk after completion.
 */
struct cycle_data {
    /* Metadata */
    uint32_t start_timestamp;       /* Unix timestamp at cycle start */
    uint32_t cycle_number;          /* Monotonic cycle counter */
    uint8_t  status_flags;          /* Bitfield (STATUS_* flags) */
    uint8_t  ext_flags;             /* Extended flags (CYCLE_EXT_FLAG_* bits) */

    /* Battery reading — median over the lid-open ring buffer */
    uint16_t battery_mv;

    /* Baseline samples (lid open) */
    struct sample_record baseline_samples[MAX_BASELINE_SAMPLES];
    uint16_t baseline_count;

    /* Burst samples (lid closed) */
    struct sample_record burst_samples[MAX_BURST_SAMPLES];
    uint16_t burst_count;
};

/*
 * Initialize a cycle_data struct to zero.
 */
void cycle_init(struct cycle_data *cycle);

/*
 * Serialize cycle data to binary on-disk format.
 *
 * Writes: header (13) + baseline samples + burst samples + CRC32 footer
 *
 * Parameters:
 *   cycle   - source cycle data
 *   buf     - destination buffer (must be >= CYCLE_RECORD_SIZE)
 *   buf_len - size of destination buffer
 *
 * Returns: number of bytes written, or 0 on error
 */
size_t cycle_serialize(const struct cycle_data *cycle, uint8_t *buf, size_t buf_len);

/*
 * Fill samples[from..to-1] with zeroed gap markers carrying the given flag.
 * Each entry's timestamp is set to cycle_start_ts + i * interval_sec.
 * Used to mark missed samples after device reset or BLE-induced gaps.
 */
void cycle_backfill_gap_samples(struct sample_record *samples,
                                uint16_t from, uint16_t to,
                                uint32_t cycle_start_ts,
                                uint16_t interval_sec,
                                uint8_t flag);

/* Forward declaration to avoid pulling config.h into every cycle.h consumer. */
struct fluxbot_config;

/*
 * Position of `now` relative to a cycle that started at cycle_start.
 * Used by post-BLE resume logic to choose recovery action.
 */
typedef enum {
    CYCLE_POS_BEFORE_START,   /* elapsed < 0 (clock went backward) */
    CYCLE_POS_IN_BASELINE,    /* 0 <= elapsed < baseline_window */
    CYCLE_POS_IN_BURST,       /* baseline_window <= elapsed < cycle_window */
    CYCLE_POS_PAST_END,       /* elapsed >= cycle_window */
} cycle_position_t;

/*
 * Classify elapsed time (now - cycle_start, seconds) against the cycle
 * window defined by config. Pure: depends only on inputs.
 */
cycle_position_t cycle_classify_position(int64_t elapsed_sec,
                                         const struct fluxbot_config *cfg);

/*
 * Return the baseline sample index that corresponds to elapsed_sec into a
 * cycle, clamped to the configured baseline sample count. Pure.
 *
 * Note: does NOT floor against an existing baseline_count. Callers needing
 * "must not regress past samples already taken" apply that rule themselves.
 */
uint16_t cycle_baseline_sample_index(uint32_t elapsed_sec,
                                     const struct fluxbot_config *cfg);

/*
 * Finalize a cycle as incomplete: fill any remaining baseline slots
 * (from cycle->baseline_count to baseline_max) and remaining burst slots
 * (from cycle->burst_count to burst_max) with gap markers carrying `flag`.
 * Sets baseline_count and burst_count to their max values and ORs
 * STATUS_INCOMPLETE into status_flags.
 *
 * Operates only on the passed cycle struct. Caller is responsible for
 * subsequent persistence (storage_queue_write / save_current_cycle).
 */
void cycle_finalize_with_gap_markers(struct cycle_data *cycle,
                                     const struct fluxbot_config *cfg,
                                     uint8_t flag);

/* Populate cycle as a fresh in-progress cycle at slot_start; backfill baseline
 * 0..expected as gap markers with `flag`. Returns expected. Caller must have
 * classified elapsed_sec as IN_BASELINE. */
uint16_t cycle_setup_baseline_in_progress(struct cycle_data *cycle,
                                          uint32_t slot_start,
                                          uint32_t elapsed_sec,
                                          const struct fluxbot_config *cfg,
                                          uint8_t flag);

#endif /* FLUXBOT_CYCLE_H */
