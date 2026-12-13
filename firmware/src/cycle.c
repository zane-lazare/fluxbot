/* SPDX-License-Identifier: MIT */
/*
 * Fluxbot - Measurement Cycle Data
 * Serialization and deserialization for SD card storage.
 */

#include <zephyr/kernel.h>
#include <zephyr/logging/log.h>
#include <zephyr/sys/crc.h>
#include <string.h>

#include "cycle.h"
#include "config.h"

LOG_MODULE_REGISTER(cycle, LOG_LEVEL_DBG);

/*
 * Initialize cycle data to zero.
 */
void cycle_init(struct cycle_data *cycle)
{
    memset(cycle, 0, sizeof(*cycle));
}

/*
 * Pack a uint32 into a buffer in little-endian order.
 */
static inline void pack_u32(uint8_t *buf, uint32_t val)
{
    buf[0] = (uint8_t)(val);
    buf[1] = (uint8_t)(val >> 8);
    buf[2] = (uint8_t)(val >> 16);
    buf[3] = (uint8_t)(val >> 24);
}

/*
 * Pack a uint16 into a buffer in little-endian order.
 */
static inline void pack_u16(uint8_t *buf, uint16_t val)
{
    buf[0] = (uint8_t)(val);
    buf[1] = (uint8_t)(val >> 8);
}

/*
 * Pack an int16 into a buffer in little-endian order.
 */
static inline void pack_i16(uint8_t *buf, int16_t val)
{
    pack_u16(buf, (uint16_t)val);
}

/*
 * Serialize a single sample record (13 bytes).
 */
static void serialize_sample(uint8_t *buf, const struct sample_record *sample)
{
    pack_u32(&buf[0], sample->timestamp);
    pack_u16(&buf[4], sample->co2_ppm);
    pack_i16(&buf[6], sample->temperature);
    pack_u16(&buf[8], sample->humidity);
    pack_u16(&buf[10], sample->pressure);
    buf[12] = sample->flags;
}

/*
 * Serialize cycle data to binary on-disk format.
 */
size_t cycle_serialize(const struct cycle_data *cycle, uint8_t *buf, size_t buf_len)
{
    size_t pos = 0;

    size_t needed = CYCLE_HEADER_SIZE_V4
                  + ((size_t)cycle->baseline_count * SAMPLE_RECORD_SIZE)
                  + ((size_t)cycle->burst_count    * SAMPLE_RECORD_SIZE)
                  + CYCLE_FOOTER_SIZE;

    if (buf_len < needed) {
        LOG_ERR("Buffer too small: need %d, have %d", needed, buf_len);
        return 0;
    }

    if (cycle->baseline_count > MAX_BASELINE_SAMPLES ||
        cycle->burst_count > MAX_BURST_SAMPLES) {
        LOG_ERR("Sample count out of range: baseline=%d, burst=%d",
                cycle->baseline_count, cycle->burst_count);
        return 0;
    }

    /* --- Cycle header (13 bytes, v4) --- */
    pack_u32(&buf[pos], cycle->start_timestamp);             pos += 4;
    pack_u16(&buf[pos], cycle->baseline_count);              pos += 2;
    pack_u16(&buf[pos], cycle->burst_count);                 pos += 2;
    buf[pos++] = cycle->status_flags;
    buf[pos++] = (uint8_t)(cycle->ext_flags | CYCLE_EXT_FLAG_V4);
    buf[pos++] = CYCLE_FORMAT_VERSION_V4;
    pack_u16(&buf[pos], cycle->battery_mv);                  pos += 2;

    /* --- Baseline samples --- */
    for (uint16_t i = 0; i < cycle->baseline_count; i++) {
        serialize_sample(&buf[pos], &cycle->baseline_samples[i]);
        pos += SAMPLE_RECORD_SIZE;
    }

    /* --- Burst samples --- */
    for (uint16_t i = 0; i < cycle->burst_count; i++) {
        serialize_sample(&buf[pos], &cycle->burst_samples[i]);
        pos += SAMPLE_RECORD_SIZE;
    }

    /* --- CRC32 footer --- */
    uint32_t crc = crc32_ieee(buf, pos);
    pack_u32(&buf[pos], crc); pos += 4;

    LOG_DBG("Serialized cycle v4: %d bytes (baseline=%d, burst=%d, batt=%u, crc=0x%08x)",
            pos, cycle->baseline_count, cycle->burst_count,
            cycle->battery_mv, crc);

    return pos;
}

void cycle_backfill_gap_samples(struct sample_record *samples,
                                uint16_t from, uint16_t to,
                                uint32_t cycle_start_ts,
                                uint16_t interval_sec,
                                uint8_t flag)
{
    for (uint16_t i = from; i < to; i++) {
        samples[i].timestamp = cycle_start_ts + (uint32_t)(i * interval_sec);
        samples[i].co2_ppm = 0;
        samples[i].temperature = 0;
        samples[i].humidity = 0;
        samples[i].pressure = 0;
        samples[i].flags = flag;
    }
    if (from < to) {
        const char *reason = (flag == SAMPLE_FLAG_RESET_GAP) ? "reset" : "BLE";
        LOG_INF("Backfilled samples %d-%d with %s gap markers",
                from, to - 1, reason);
    } else {
        LOG_INF("No gap samples to backfill (resume at %d)", from);
    }
}

cycle_position_t cycle_classify_position(int64_t elapsed_sec,
                                         const struct fluxbot_config *cfg)
{
    if (elapsed_sec < 0) {
        return CYCLE_POS_BEFORE_START;
    }
    uint32_t baseline_window = (uint32_t)cfg->baseline_duration_min * 60;
    uint32_t cycle_window = baseline_window
                          + (uint32_t)cfg->burst_duration_min * 60;
    if ((uint32_t)elapsed_sec < baseline_window) {
        return CYCLE_POS_IN_BASELINE;
    }
    if ((uint32_t)elapsed_sec < cycle_window) {
        return CYCLE_POS_IN_BURST;
    }
    return CYCLE_POS_PAST_END;
}

uint16_t cycle_baseline_sample_index(uint32_t elapsed_sec,
                                     const struct fluxbot_config *cfg)
{
    uint16_t max_count = (uint16_t)((uint32_t)cfg->baseline_duration_min * 60
                                    / cfg->baseline_interval_sec);
    if (max_count == 0) {
        return 0;
    }
    uint32_t idx = elapsed_sec / cfg->baseline_interval_sec;
    /* Valid slots are 0..max_count-1. A resume that lands in the remainder
     * tail of a non-divisible window (or past the end) maps to the last
     * slot, never one past it — otherwise the caller OOB-writes. */
    if (idx >= max_count) {
        return (uint16_t)(max_count - 1);
    }
    return (uint16_t)idx;
}

void cycle_finalize_with_gap_markers(struct cycle_data *cycle,
                                     const struct fluxbot_config *cfg,
                                     uint8_t flag)
{
    uint16_t baseline_max = (uint16_t)((uint32_t)cfg->baseline_duration_min * 60
                                       / cfg->baseline_interval_sec);
    uint16_t burst_max = (uint16_t)((uint32_t)cfg->burst_duration_min * 60
                                    / cfg->burst_interval_sec);
    uint32_t baseline_window_sec = (uint32_t)cfg->baseline_duration_min * 60;

    cycle_backfill_gap_samples(cycle->baseline_samples,
                               cycle->baseline_count, baseline_max,
                               cycle->start_timestamp,
                               cfg->baseline_interval_sec,
                               flag);
    cycle->baseline_count = baseline_max;

    /* The burst starts when the lid finishes closing, so once a real burst
     * sample exists the gap markers continue its time grid; before that
     * they sit on the nominal grid from the end of the baseline window. */
    uint32_t burst_base = cycle->start_timestamp + baseline_window_sec;
    if (cycle->burst_count > 0 && cycle->burst_samples[0].timestamp != 0) {
        burst_base = cycle->burst_samples[0].timestamp;
    }
    cycle_backfill_gap_samples(cycle->burst_samples,
                               cycle->burst_count, burst_max,
                               burst_base,
                               cfg->burst_interval_sec,
                               flag);
    cycle->burst_count = burst_max;

    cycle->status_flags |= STATUS_INCOMPLETE;
}

uint16_t cycle_setup_baseline_in_progress(struct cycle_data *cycle,
                                          uint32_t slot_start,
                                          uint32_t elapsed_sec,
                                          const struct fluxbot_config *cfg,
                                          uint8_t flag)
{
    cycle_init(cycle);
    cycle->start_timestamp = slot_start;
    uint16_t expected = cycle_baseline_sample_index(elapsed_sec, cfg);
    cycle_backfill_gap_samples(cycle->baseline_samples,
                               0, expected, slot_start,
                               cfg->baseline_interval_sec,
                               flag);
    cycle->baseline_count = expected;
    return expected;
}
