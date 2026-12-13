/* SPDX-License-Identifier: MIT */
/*
 * Fluxbot - Configuration
 * Loaded from config.txt on SD card, editable via BLE
 */

#ifndef FLUXBOT_CONFIG_H
#define FLUXBOT_CONFIG_H

#include <stdbool.h>
#include <stdint.h>

/*
 * String field sizes
 */
#define CONFIG_ID_MAX_LEN       16
#define CONFIG_PHY_MAX_LEN      12

/*
 * Default values
 */
#define CONFIG_DEFAULT_DEVICE_ID        "FLUX-000"
#define CONFIG_DEFAULT_SITE_ID          "UNKNOWN"
#define CONFIG_DEFAULT_BLE_PASSKEY      "123456"
#define CONFIG_DEFAULT_BLE_PHY          "coded_s8"

#define CONFIG_DEFAULT_SERVO_OPEN_US    2400
#define CONFIG_DEFAULT_SERVO_CLOSED_US  500
#define CONFIG_DEFAULT_SERVO_REST_US    1500
/* 0: hold position after a move. Returning to rest before the hall poll
 * makes lid-close verification fail on current hardware. */
#define CONFIG_DEFAULT_SERVO_REST_ENABLED  0
#define CONFIG_DEFAULT_SERVO_MOVE_DURATION_MS  0

#define CONFIG_DEFAULT_WAKE_INTERVAL_MIN    60
#define CONFIG_DEFAULT_CYCLE_OFFSET_MIN     0

#define CONFIG_DEFAULT_BASELINE_INTERVAL_SEC    60  /* 1 sample per minute */
#define CONFIG_DEFAULT_BURST_INTERVAL_SEC       6   /* 1 sample per 6 seconds */
#define CONFIG_DEFAULT_BASELINE_DURATION_MIN    50
#define CONFIG_DEFAULT_BURST_DURATION_MIN       10

#define CONFIG_DEFAULT_CHAMBER_VOLUME_ML    5000
#define CONFIG_DEFAULT_CHAMBER_AREA_CM2     314

#define CONFIG_DEFAULT_START_MODE           0   /* 0=wait for next slot, 1=immediate */

#define CONFIG_DEFAULT_LIVE_READINGS_INTERVAL_SEC   5

#define CONFIG_DEFAULT_IDLE_TIMEOUT_SEC 300  /* 5 min, preserves prior behavior */

/*
 * Valid ranges for numeric config fields.
 * Used by config_validate() for per-field clamping.
 * App-side validation should use the same bounds.
 */

/* Timing */
#define CONFIG_MIN_BASELINE_INTERVAL_SEC    30
#define CONFIG_MAX_BASELINE_INTERVAL_SEC    3600
#define CONFIG_MIN_BURST_INTERVAL_SEC       1
#define CONFIG_MAX_BURST_INTERVAL_SEC       600
#define CONFIG_MIN_WAKE_INTERVAL_MIN        1
#define CONFIG_MAX_WAKE_INTERVAL_MIN        1440
#define CONFIG_MIN_DURATION_MIN             1
#define CONFIG_MAX_DURATION_MIN             720

/* Servo (microseconds). Bounds match the driver's physical clamp
 * (SERVO_MIN_PULSE_US/SERVO_MAX_PULSE_US in servo.c) so a value that
 * passes config validation is never silently re-clamped by the driver. */
#define CONFIG_MIN_SERVO_US                 500
#define CONFIG_MAX_SERVO_US                 2500
/* Move duration: 0 = instant move; servo.c then scales the settle time
 * with the pulse delta (~1 ms per us, see scaled_settle_ms). Nonzero
 * values slew the servo and get only the 200 ms base settle, which is
 * safe only when the slew lasts at least the physical travel time. The
 * widest admissible swing is 2500 - 500 = 2000 us, so nonzero durations
 * below 2000 ms could cut PWM before the servo reaches its target. */
#define CONFIG_MIN_SERVO_MOVE_DURATION_MS   2000
#define CONFIG_MAX_SERVO_MOVE_DURATION_MS   5000

/* Chamber geometry */
#define CONFIG_MIN_CHAMBER_VOLUME_ML        100
#define CONFIG_MAX_CHAMBER_VOLUME_ML        50000
#define CONFIG_MIN_CHAMBER_AREA_CM2         10
#define CONFIG_MAX_CHAMBER_AREA_CM2         10000

/* Live readings stream cadence (seconds between pushes on 0x0027) */
#define CONFIG_MIN_LIVE_READINGS_INTERVAL_SEC   1
#define CONFIG_MAX_LIVE_READINGS_INTERVAL_SEC   60

/* BLE idle timeout (seconds before disconnect after last activity) */
#define CONFIG_MIN_IDLE_TIMEOUT_SEC     60
#define CONFIG_MAX_IDLE_TIMEOUT_SEC     3600

#ifdef CONFIG_FLUXBOT_BENCH_SHELL
/*
 * Bench injection: 'flux inject config-read-err' (bench_shell.c)
 * writes this magic into GPREGRET2 before a reboot; config_load() consumes
 * it and simulates a -EIO open failure without touching config.txt.
 * GPREGRET2 survives soft/system reset but not a power-cycle, and is
 * otherwise unused here (the Adafruit bootloader magics live in GPREGRET).
 */
#define CONFIG_INJECT_READ_ERR_MAGIC    0xB6

/* Bench injection: fail the first n mount_sd() calls after a reset. GPREGRET2
 * = CONFIG_INJECT_BOOT_MOUNT_FAIL_TAG | n (n in 1..15). The read-err magic is 0xB6, so the tag nibble is not 0xB;
 * only one injection can be armed per reset. */
#define CONFIG_INJECT_BOOT_MOUNT_FAIL_TAG   0xA0
#define CONFIG_INJECT_BOOT_MOUNT_FAIL_MASK  0xF0

/* More one-shot GPREGRET2 injections, consumed at their first use after a
 * reset (same rules: one per reset, a power-cycle disarms):
 *   0xB7  config.txt read fails -EIO after its first line
 *   0xB8  the first data-file header read fails -EIO
 *   0xB9  the boot index scan's read fails -EIO at the fourth record */
#define CONFIG_INJECT_MIDREAD_ERR_MAGIC     0xB7
#define STORAGE_INJECT_HDR_READ_ERR_MAGIC   0xB8
#define STORAGE_INJECT_INDEX_READ_ERR_MAGIC 0xB9
#endif

/*
 * Configuration structure
 * All fields populated from config.txt on SD card.
 * BLE-writable fields are persisted back to config.txt on change.
 */
struct fluxbot_config {
    /* Identity */
    char device_id[CONFIG_ID_MAX_LEN];
    char site_id[CONFIG_ID_MAX_LEN];

    /* BLE */
    char ble_passkey[8];            /* 6-digit ASCII + null */
    char ble_phy[CONFIG_PHY_MAX_LEN];

    /* Servo positions (microseconds) */
    uint16_t servo_open_us;
    uint16_t servo_closed_us;
    uint16_t servo_rest_us;
    uint8_t  servo_rest_enabled;
    uint16_t servo_move_duration_ms;

    /* Wake schedule */
    uint16_t wake_interval_min;
    uint16_t cycle_offset_min;

    /* Sampling parameters */
    uint16_t baseline_interval_sec;
    uint16_t baseline_duration_min;
    uint16_t burst_interval_sec;
    uint16_t burst_duration_min;

    /* Chamber geometry from config.txt: a fleet default, never the unit's
     * own value (that is NVS flux/unit). Use config_effective_geometry()
     * for the value in force. geometry_in_file says which of the two keys
     * the file carried; config_save() writes back only those. */
    uint16_t chamber_volume_ml;
    uint16_t chamber_area_cm2;
    uint8_t  geometry_in_file;      /* GEOMETRY_IN_FILE_* */

    /* Start mode: 0=wait for next slot, 1=immediate (resume into current window) */
    uint8_t start_mode;

    /* Live readings stream cadence — seconds between 0x0027 notifications */
    uint16_t live_readings_interval_sec;

    /* BLE session idle timeout in seconds. 0 = disabled (no auto-disconnect).
     * Otherwise clamped to [60, 3600]. */
    uint16_t idle_timeout_sec;

    /* Data transfer state (persisted across reboots) */
    uint32_t last_collected;        /* Last cycle number downloaded via BLE */
};

/*
 * Load configuration from SD card (config.txt).
 * Returns 0 on success, negative errno on failure.
 * On failure, caller should use config_set_defaults().
 */
int config_load(struct fluxbot_config *config);

/*
 * Save configuration to SD card (config.txt).
 * Called after BLE-initiated changes.
 * Returns 0 on success, negative errno on failure.
 */
int config_save(const struct fluxbot_config *config);

/*
 * Populate config with compiled-in defaults.
 */
void config_set_defaults(struct fluxbot_config *config);

/*
 * Validate and clamp config fields to safe ranges.
 * Returns number of fields that were clamped (0 = all valid).
 */
int config_validate(struct fluxbot_config *config);

/*
 * Validate cross-field config invariants (separate from per-field clamping
 * done by config_validate). Checks include:
 *   - intervals respect minimum values
 *   - baseline + burst durations fit within wake interval
 *   - wake_interval_min divides 1440 evenly
 *   - derived baseline/burst sample counts fit array bounds
 *   - cycle offset is within wake interval
 *
 * Returns true if all invariants hold.
 * Returns false after logging the first violation.
 */
bool config_validate_invariants(const struct fluxbot_config *config);

#define GEOMETRY_IN_FILE_VOLUME  BIT(0)
#define GEOMETRY_IN_FILE_AREA    BIT(1)

/*
 * Effective chamber geometry, per field: the unit's own value (NVS
 * flux/unit) when it has one, else the config.txt default when the file
 * carried the key, else the compiled default. source is the lower of the
 * two fields' sources, so it reads GEOMETRY_SOURCE_UNIT only when both
 * fields are the unit's own and GEOMETRY_SOURCE_NOT_SET when either is the
 * compiled default. Reported in 0x002A byte 24.
 */
#define GEOMETRY_SOURCE_NOT_SET  0
#define GEOMETRY_SOURCE_FILE     1
#define GEOMETRY_SOURCE_UNIT     2

struct chamber_geometry {
    uint16_t volume_ml;
    uint16_t area_cm2;
    uint8_t  source;    /* GEOMETRY_SOURCE_* */
};

void config_effective_geometry(const struct fluxbot_config *config,
                               struct chamber_geometry *out);

/*
 * Measurement-settings marker: CRC32 (IEEE) of the settings which define
 * what a cycle means, from a validated config. Input, in this order:
 * wake_interval_min, baseline_duration_min, baseline_interval_sec,
 * burst_duration_min, burst_interval_sec, then the effective chamber volume
 * and area (config_effective_geometry), each u16 little-endian, then
 * device_id and site_id,
 * each followed by its terminating NUL. BLE, servo, cycle offset, start
 * mode, live interval, idle timeout and last_collected are left out.
 */
uint32_t config_settings_hash(const struct fluxbot_config *config);

#endif /* FLUXBOT_CONFIG_H */
