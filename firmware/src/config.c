/* SPDX-License-Identifier: MIT */
/*
 * Fluxbot - Configuration Module
 * Parses and persists config.txt on SD card (key=value format)
 */

#include <zephyr/kernel.h>
#include <zephyr/logging/log.h>
#include <zephyr/fs/fs.h>
#include <zephyr/sys/byteorder.h>
#include <zephyr/sys/crc.h>
#include <stdlib.h>
#include <string.h>

#ifdef CONFIG_FLUXBOT_BENCH_SHELL
#include <hal/nrf_power.h>      /* GPREGRET2 for the config read-err injection */
#endif

#include "config.h"
#include "sensors.h"
#include "storage.h"
#include "alarm.h"

LOG_MODULE_REGISTER(config, LOG_LEVEL_INF);

#define CONFIG_FILE_PATH    "/SD:/config.txt"
#define CONFIG_TMP_PATH     "/SD:/config.tmp"
#define LINE_BUF_SIZE       128

/*
 * Set all config fields to compiled-in defaults
 */
void config_set_defaults(struct fluxbot_config *config)
{
    memset(config, 0, sizeof(*config));

    strncpy(config->device_id, CONFIG_DEFAULT_DEVICE_ID, sizeof(config->device_id) - 1);
    strncpy(config->site_id, CONFIG_DEFAULT_SITE_ID, sizeof(config->site_id) - 1);
    strncpy(config->ble_passkey, CONFIG_DEFAULT_BLE_PASSKEY, sizeof(config->ble_passkey) - 1);
    strncpy(config->ble_phy, CONFIG_DEFAULT_BLE_PHY, sizeof(config->ble_phy) - 1);

    config->servo_open_us   = CONFIG_DEFAULT_SERVO_OPEN_US;
    config->servo_closed_us = CONFIG_DEFAULT_SERVO_CLOSED_US;
    config->servo_rest_us   = CONFIG_DEFAULT_SERVO_REST_US;
    config->servo_rest_enabled      = CONFIG_DEFAULT_SERVO_REST_ENABLED;
    config->servo_move_duration_ms  = CONFIG_DEFAULT_SERVO_MOVE_DURATION_MS;

    config->wake_interval_min = CONFIG_DEFAULT_WAKE_INTERVAL_MIN;
    config->cycle_offset_min  = CONFIG_DEFAULT_CYCLE_OFFSET_MIN;

    config->baseline_interval_sec  = CONFIG_DEFAULT_BASELINE_INTERVAL_SEC;
    config->baseline_duration_min  = CONFIG_DEFAULT_BASELINE_DURATION_MIN;
    config->burst_interval_sec     = CONFIG_DEFAULT_BURST_INTERVAL_SEC;
    config->burst_duration_min     = CONFIG_DEFAULT_BURST_DURATION_MIN;

    config->chamber_volume_ml = CONFIG_DEFAULT_CHAMBER_VOLUME_ML;
    config->chamber_area_cm2  = CONFIG_DEFAULT_CHAMBER_AREA_CM2;

    config->start_mode = CONFIG_DEFAULT_START_MODE;

    config->live_readings_interval_sec = CONFIG_DEFAULT_LIVE_READINGS_INTERVAL_SEC;

    config->idle_timeout_sec = CONFIG_DEFAULT_IDLE_TIMEOUT_SEC;
}

/* SD card functions */

/*
 * Copy src to dst stripping control characters (< 0x20) and DEL (0x7F).
 * Works in place (dst == src) since the write index never runs ahead of
 * the read index. Prevents a stray newline in a string field from
 * injecting a line into config.txt and corrupting the key=value structure.
 */
static void sanitize_copy(char *dst, const char *src, size_t dst_size)
{
    size_t w = 0;
    for (const char *r = src; *r && w < dst_size - 1; r++) {
        unsigned char c = (unsigned char)*r;
        if (c >= 0x20 && c != 0x7F) {
            dst[w++] = *r;
        }
    }
    dst[w] = '\0';
}

/*
 * Parse a signed numeric token with strtol. If nothing parsed (the token
 * is not a number), fall back to the compiled default and log the rejected
 * token. Values that parse but are out of range are clamped later by
 * config_validate().
 */
static long parse_long_field(const char *name, const char *val, long def)
{
    char *endptr;
    long result = strtol(val, &endptr, 10);
    if (endptr == val) {
        LOG_WRN("Config %s: \"%s\" is not a number, using default %ld",
                name, val, def);
        return def;
    }
    return result;
}

/*
 * Parse an unsigned numeric token with strtoul. Same not-a-number fallback
 * as parse_long_field. Note: a negative token ("-5") still "parses" (strtoul
 * wraps it to a huge value) and so bypasses the fallback — callers must
 * range-clamp the result (config_validate does this for last_collected).
 */
static uint32_t parse_u32_field(const char *name, const char *val, uint32_t def)
{
    char *endptr;
    unsigned long result = strtoul(val, &endptr, 10);
    if (endptr == val) {
        LOG_WRN("Config %s: \"%s\" is not a number, using default %u",
                name, val, def);
        return def;
    }
    return (uint32_t)result;
}

/*
 * Parse a single key=value line into config struct.
 * Ignores comments (#) and blank lines.
 */
static void parse_line(struct fluxbot_config *config, const char *line)
{
    /* Skip whitespace */
    while (*line == ' ' || *line == '\t') {
        line++;
    }

    /* Skip comments and blank lines */
    if (*line == '#' || *line == '\n' || *line == '\r' || *line == '\0') {
        return;
    }

    /* Find '=' separator */
    const char *eq = strchr(line, '=');
    if (!eq) {
        return;
    }

    /* Extract key (before '=') and value (after '=') */
    size_t key_len = eq - line;
    const char *val = eq + 1;

    /* Trim trailing whitespace/newline from value */
    size_t val_len = strlen(val);
    while (val_len > 0 && (val[val_len - 1] == '\n' ||
                           val[val_len - 1] == '\r' ||
                           val[val_len - 1] == ' ')) {
        val_len--;
    }

    /* Helper: compare key name */
    #define KEY_IS(name) (key_len == strlen(name) && strncmp(line, name, key_len) == 0)

    /* String fields */
    if (KEY_IS("device_id")) {
        size_t copy_len = val_len < sizeof(config->device_id) - 1
                          ? val_len : sizeof(config->device_id) - 1;
        memcpy(config->device_id, val, copy_len);
        config->device_id[copy_len] = '\0';
        sanitize_copy(config->device_id, config->device_id,
                      sizeof(config->device_id));
    } else if (KEY_IS("site_id")) {
        size_t copy_len = val_len < sizeof(config->site_id) - 1
                          ? val_len : sizeof(config->site_id) - 1;
        memcpy(config->site_id, val, copy_len);
        config->site_id[copy_len] = '\0';
        sanitize_copy(config->site_id, config->site_id,
                      sizeof(config->site_id));
    } else if (KEY_IS("ble_passkey")) {
        size_t copy_len = val_len < sizeof(config->ble_passkey) - 1
                          ? val_len : sizeof(config->ble_passkey) - 1;
        memcpy(config->ble_passkey, val, copy_len);
        config->ble_passkey[copy_len] = '\0';
        sanitize_copy(config->ble_passkey, config->ble_passkey,
                      sizeof(config->ble_passkey));
    } else if (KEY_IS("ble_phy")) {
        size_t copy_len = val_len < sizeof(config->ble_phy) - 1
                          ? val_len : sizeof(config->ble_phy) - 1;
        memcpy(config->ble_phy, val, copy_len);
        config->ble_phy[copy_len] = '\0';
        sanitize_copy(config->ble_phy, config->ble_phy,
                      sizeof(config->ble_phy));
    }
    /* Servo positions */
    else if (KEY_IS("servo_open_us")) {
        config->servo_open_us = (uint16_t)parse_long_field(
            "servo_open_us", val, CONFIG_DEFAULT_SERVO_OPEN_US);
    } else if (KEY_IS("servo_closed_us")) {
        config->servo_closed_us = (uint16_t)parse_long_field(
            "servo_closed_us", val, CONFIG_DEFAULT_SERVO_CLOSED_US);
    } else if (KEY_IS("servo_rest_us")) {
        config->servo_rest_us = (uint16_t)parse_long_field(
            "servo_rest_us", val, CONFIG_DEFAULT_SERVO_REST_US);
    } else if (KEY_IS("servo_rest_enabled")) {
        config->servo_rest_enabled = (uint8_t)parse_long_field(
            "servo_rest_enabled", val, CONFIG_DEFAULT_SERVO_REST_ENABLED);
    } else if (KEY_IS("servo_move_duration_ms")) {
        config->servo_move_duration_ms = (uint16_t)parse_long_field(
            "servo_move_duration_ms", val, CONFIG_DEFAULT_SERVO_MOVE_DURATION_MS);
    }
    /* Wake schedule */
    else if (KEY_IS("wake_interval_min")) {
        config->wake_interval_min = (uint16_t)parse_long_field(
            "wake_interval_min", val, CONFIG_DEFAULT_WAKE_INTERVAL_MIN);
    } else if (KEY_IS("cycle_offset_min")) {
        config->cycle_offset_min = (uint16_t)parse_long_field(
            "cycle_offset_min", val, CONFIG_DEFAULT_CYCLE_OFFSET_MIN);
    } else if (KEY_IS("wake_duration_min")) {
        LOG_WRN("Deprecated config key ignored: wake_duration_min");
    } else if (KEY_IS("wake_offset_min")) {
        LOG_WRN("Deprecated config key ignored: wake_offset_min");
    }
    /* Sampling parameters */
    else if (KEY_IS("baseline_interval_sec")) {
        config->baseline_interval_sec = (uint16_t)parse_long_field(
            "baseline_interval_sec", val, CONFIG_DEFAULT_BASELINE_INTERVAL_SEC);
    } else if (KEY_IS("baseline_duration_min")) {
        config->baseline_duration_min = (uint16_t)parse_long_field(
            "baseline_duration_min", val, CONFIG_DEFAULT_BASELINE_DURATION_MIN);
    } else if (KEY_IS("burst_interval_sec")) {
        config->burst_interval_sec = (uint16_t)parse_long_field(
            "burst_interval_sec", val, CONFIG_DEFAULT_BURST_INTERVAL_SEC);
    } else if (KEY_IS("burst_duration_min")) {
        config->burst_duration_min = (uint16_t)parse_long_field(
            "burst_duration_min", val, CONFIG_DEFAULT_BURST_DURATION_MIN);
    } else if (KEY_IS("baseline_samples")) {
        LOG_WRN("Deprecated config key ignored: baseline_samples");
    } else if (KEY_IS("burst_samples")) {
        LOG_WRN("Deprecated config key ignored: burst_samples");
    }
    /* Chamber geometry */
    else if (KEY_IS("chamber_volume_ml")) {
        config->chamber_volume_ml = (uint16_t)parse_long_field(
            "chamber_volume_ml", val, CONFIG_DEFAULT_CHAMBER_VOLUME_ML);
        config->geometry_in_file |= GEOMETRY_IN_FILE_VOLUME;
    } else if (KEY_IS("chamber_area_cm2")) {
        config->chamber_area_cm2 = (uint16_t)parse_long_field(
            "chamber_area_cm2", val, CONFIG_DEFAULT_CHAMBER_AREA_CM2);
        config->geometry_in_file |= GEOMETRY_IN_FILE_AREA;
    }
    /* Start mode */
    else if (KEY_IS("start_mode")) {
        config->start_mode = (uint8_t)parse_long_field(
            "start_mode", val, CONFIG_DEFAULT_START_MODE);
    }
    /* Live readings stream */
    else if (KEY_IS("live_readings_interval_sec")) {
        config->live_readings_interval_sec = (uint16_t)parse_long_field(
            "live_readings_interval_sec", val,
            CONFIG_DEFAULT_LIVE_READINGS_INTERVAL_SEC);
    }
    /* BLE idle timeout */
    else if (KEY_IS("idle_timeout_sec")) {
        config->idle_timeout_sec = (uint16_t)parse_long_field(
            "idle_timeout_sec", val, CONFIG_DEFAULT_IDLE_TIMEOUT_SEC);
    }
    /* Transfer state */
    else if (KEY_IS("last_collected")) {
        config->last_collected = parse_u32_field("last_collected", val, 0);
    } else {
        /* Null-terminate key for logging */
        char key_buf[32];
        size_t klen = key_len < sizeof(key_buf) - 1 ? key_len : sizeof(key_buf) - 1;
        memcpy(key_buf, line, klen);
        key_buf[klen] = '\0';
        LOG_WRN("Unknown config key: %s", key_buf);
    }

    #undef KEY_IS
}

/*
 * Read a line from a file (up to max_len - 1 chars).
 * Returns number of chars read, or 0 on EOF, or negative on error.
 */
static int read_line(struct fs_file_t *file, char *buf, size_t max_len)
{
    size_t pos = 0;
    char ch;
    int ret;
    bool got_newline = false;

    while (pos < max_len - 1) {
        ret = fs_read(file, &ch, 1);
        if (ret == 0) {
            /* EOF */
            break;
        }
        if (ret < 0) {
            return ret;
        }

        buf[pos++] = ch;

        if (ch == '\n') {
            got_newline = true;
            break;
        }
    }

    buf[pos] = '\0';

    /* Over-long line: the buffer filled before a newline arrived. Discard
     * the rest of the line (up to and including the next '\n') so its tail
     * is not re-read and mis-parsed as a fresh line on the next call. */
    if (pos == max_len - 1 && !got_newline) {
        LOG_WRN("Config line too long (>%u chars), discarding remainder",
                (unsigned int)(max_len - 1));
        while (1) {
            ret = fs_read(file, &ch, 1);
            if (ret <= 0 || ch == '\n') {
                break;
            }
        }
    }

    return (int)pos;
}

/*
 * Load configuration from config.txt on SD card.
 * Caller must ensure SD card is mounted before calling.
 */
int config_load(struct fluxbot_config *config)
{
    struct fs_file_t file;
    char line[LINE_BUF_SIZE];
    int ret;

    /* Start with defaults, then overlay with file values */
    config_set_defaults(config);

#ifdef CONFIG_FLUXBOT_BENCH_SHELL
    /* Config-read-error injection, armed pre-reboot via GPREGRET2 (RAM does not survive
     * reset). Consume the magic and fail the load with a non-ENOENT error
     * without touching config.txt — same shape as a transient open failure. */
    if (nrf_power_gpregret_get(NRF_POWER, 1) == CONFIG_INJECT_READ_ERR_MAGIC) {
        nrf_power_gpregret_set(NRF_POWER, 1, 0);
        LOG_ERR("BENCH-INJECT config-read-err fired: simulating config.txt "
                "open failure (-EIO), file untouched");
        return -EIO;
    }
#endif

    fs_file_t_init(&file);
    ret = fs_open(&file, CONFIG_FILE_PATH, FS_O_READ);
    if (ret == -ENOENT) {
        /* config.txt genuinely missing. A power cut inside config_save()'s
         * swap (the FATFS shim's internal unlink+rename) leaves only the
         * fully-written-and-synced config.tmp — adopt it. Only do this on
         * -ENOENT: a transient open error (e.g. -EIO) must NOT trigger the
         * tmp swap, or a flaky read would clobber the real config. */
        if (fs_rename(CONFIG_TMP_PATH, CONFIG_FILE_PATH) == 0) {
            LOG_WRN("config.txt missing — recovered from config.tmp");
            ret = fs_open(&file, CONFIG_FILE_PATH, FS_O_READ);
        }
        if (ret) {
            LOG_WRN("config.txt not found (%d), using defaults", ret);
            return ret;
        }
    } else if (ret != 0) {
        LOG_ERR("config.txt open failed (%d), using defaults for this boot "
                "WITHOUT rewriting the file", ret);
        return ret;
    }

#ifdef CONFIG_FLUXBOT_BENCH_SHELL
    bool inject_midread = false;
    int lines_read = 0;
    if (nrf_power_gpregret_get(NRF_POWER, 1) == CONFIG_INJECT_MIDREAD_ERR_MAGIC) {
        nrf_power_gpregret_set(NRF_POWER, 1, 0);
        inject_midread = true;
    }
#endif

    while (1) {
        ret = read_line(&file, line, sizeof(line));
#ifdef CONFIG_FLUXBOT_BENCH_SHELL
        if (inject_midread && lines_read == 1) {
            LOG_ERR("BENCH-INJECT config-midread-err fired: simulating a "
                    "read error after line 1 (-EIO)");
            ret = -EIO;
        }
        lines_read++;
#endif
        if (ret < 0) {
            /* A read error is not the end of the file: returning 0 here
             * would make the caller write the defaults back over the card.
             * Fail the load so the "file untouched" path runs instead. */
            fs_close(&file);
            LOG_ERR("config.txt read failed (%d), using defaults for this "
                    "boot WITHOUT rewriting the file", ret);
            config_set_defaults(config);
            return ret;
        }
        if (ret == 0) {
            break;
        }
        parse_line(config, line);
    }

    fs_close(&file);
    LOG_INF("Config loaded: device=%s site=%s", config->device_id, config->site_id);
    return 0;
}

/*
 * Save configuration to config.txt on SD card.
 *
 * Atomic against power loss: the full file is written and synced as
 * config.tmp first, then swapped in via fs_rename (Zephyr's FATFS shim
 * replaces an existing target by stat+unlink+rename internally). That
 * internal sequence is still not atomic on FAT, so a power cut inside
 * it can leave only the complete .tmp — config_load() adopts it on the
 * next boot.
 */
int config_save(const struct fluxbot_config *config)
{
    struct fs_file_t file;
    int ret;
    char line[LINE_BUF_SIZE];
    bool write_failed = false;

    /* Sanitize string fields before writing so a control char (a stray
     * newline in particular) cannot inject a line into config.txt and
     * corrupt the key=value structure. */
    char device_id[sizeof(config->device_id)];
    char site_id[sizeof(config->site_id)];
    char ble_passkey[sizeof(config->ble_passkey)];
    char ble_phy[sizeof(config->ble_phy)];
    sanitize_copy(device_id, config->device_id, sizeof(device_id));
    sanitize_copy(site_id, config->site_id, sizeof(site_id));
    sanitize_copy(ble_passkey, config->ble_passkey, sizeof(ble_passkey));
    sanitize_copy(ble_phy, config->ble_phy, sizeof(ble_phy));

    fs_file_t_init(&file);
    ret = fs_open(&file, CONFIG_TMP_PATH, FS_O_CREATE | FS_O_WRITE);
    if (ret) {
        LOG_ERR("Failed to open config.tmp for write: %d", ret);
        return ret;
    }

    /* Truncate in case a previous partial .tmp exists (FS_O_CREATE does
     * not truncate on FATFS). A failure here can leave stale trailing
     * bytes, so treat it as a write failure. */
    if (fs_truncate(&file, 0) != 0) {
        write_failed = true;
    }

    /* Write all fields as key=value lines */
    #define WRITE_LINE(fmt, ...) do {                                \
        int n = snprintk(line, sizeof(line), fmt "\n", __VA_ARGS__); \
        if (n <= 0 || fs_write(&file, line, n) != n) {               \
            write_failed = true;                                     \
        }                                                            \
    } while (0)

    WRITE_LINE("%s", "# Fluxbot config - auto-generated");
    WRITE_LINE("device_id=%s",          device_id);
    WRITE_LINE("site_id=%s",            site_id);
    WRITE_LINE("ble_passkey=%s",        ble_passkey);
    WRITE_LINE("ble_phy=%s",            ble_phy);
    WRITE_LINE("servo_open_us=%d",      config->servo_open_us);
    WRITE_LINE("servo_closed_us=%d",    config->servo_closed_us);
    WRITE_LINE("servo_rest_us=%d",      config->servo_rest_us);
    WRITE_LINE("servo_rest_enabled=%d",     config->servo_rest_enabled);
    WRITE_LINE("servo_move_duration_ms=%d", config->servo_move_duration_ms);
    WRITE_LINE("wake_interval_min=%d",      config->wake_interval_min);
    WRITE_LINE("cycle_offset_min=%d",       config->cycle_offset_min);
    WRITE_LINE("baseline_interval_sec=%d",  config->baseline_interval_sec);
    WRITE_LINE("baseline_duration_min=%d",  config->baseline_duration_min);
    WRITE_LINE("burst_interval_sec=%d",     config->burst_interval_sec);
    WRITE_LINE("burst_duration_min=%d",     config->burst_duration_min);
    /* The fleet default goes back only if the file carried it; the unit's
     * own geometry lives in flash and is never written here. */
    if (config->geometry_in_file & GEOMETRY_IN_FILE_VOLUME) {
        WRITE_LINE("chamber_volume_ml=%d",  config->chamber_volume_ml);
    }
    if (config->geometry_in_file & GEOMETRY_IN_FILE_AREA) {
        WRITE_LINE("chamber_area_cm2=%d",   config->chamber_area_cm2);
    }
    WRITE_LINE("start_mode=%d",         config->start_mode);
    WRITE_LINE("live_readings_interval_sec=%d", config->live_readings_interval_sec);
    WRITE_LINE("idle_timeout_sec=%d",   config->idle_timeout_sec);
    WRITE_LINE("last_collected=%u",     config->last_collected);

    #undef WRITE_LINE

    ret = fs_sync(&file);
    fs_close(&file);

    if (write_failed || ret) {
        LOG_ERR("Config write failed (write_failed=%d, sync=%d) — "
                "config.txt left untouched", write_failed, ret);
        fs_unlink(CONFIG_TMP_PATH);
        return -EIO;
    }

    /* Swap in — fs_rename replaces an existing config.txt itself. */
    ret = fs_rename(CONFIG_TMP_PATH, CONFIG_FILE_PATH);
    if (ret) {
        LOG_ERR("Config rename failed: %d (recoverable from config.tmp "
                "at next load)", ret);
        return ret;
    }

    LOG_INF("Config saved");
    return 0;
}

/*
 * Clamp a uint16 field to [min, max]. Returns 1 if clamped, 0 if OK.
 */
static int clamp_u16(const char *name, uint16_t *val, uint16_t min, uint16_t max)
{
    if (*val < min) {
        LOG_WRN("Config %s=%d below minimum, clamped to %d", name, *val, min);
        *val = min;
        return 1;
    }
    if (*val > max) {
        LOG_WRN("Config %s=%d above maximum, clamped to %d", name, *val, max);
        *val = max;
        return 1;
    }
    return 0;
}

int config_validate(struct fluxbot_config *config)
{
    int clamped = 0;

    /* Timing */
    clamped += clamp_u16("baseline_interval_sec",
                         &config->baseline_interval_sec,
                         CONFIG_MIN_BASELINE_INTERVAL_SEC,
                         CONFIG_MAX_BASELINE_INTERVAL_SEC);
    clamped += clamp_u16("burst_interval_sec",
                         &config->burst_interval_sec,
                         CONFIG_MIN_BURST_INTERVAL_SEC,
                         CONFIG_MAX_BURST_INTERVAL_SEC);
    clamped += clamp_u16("wake_interval_min",
                         &config->wake_interval_min,
                         CONFIG_MIN_WAKE_INTERVAL_MIN,
                         CONFIG_MAX_WAKE_INTERVAL_MIN);
    clamped += clamp_u16("cycle_offset_min",
                         &config->cycle_offset_min,
                         0,
                         CONFIG_MAX_WAKE_INTERVAL_MIN);
    clamped += clamp_u16("baseline_duration_min",
                         &config->baseline_duration_min,
                         CONFIG_MIN_DURATION_MIN,
                         CONFIG_MAX_DURATION_MIN);
    clamped += clamp_u16("burst_duration_min",
                         &config->burst_duration_min,
                         CONFIG_MIN_DURATION_MIN,
                         CONFIG_MAX_DURATION_MIN);

    /* Each phase must yield at least one sample: an interval longer than
     * its phase (e.g. burst 1 min @ 120 s) derives a count of 0, so the
     * one sample taken is then dropped at finalize. Lower the interval to
     * the phase length. duration >= CONFIG_MIN_DURATION_MIN (1 min), so
     * duration*60 >= 60 s stays inside both interval ranges. */
    if (config->baseline_interval_sec >
        (uint32_t)config->baseline_duration_min * 60) {
        LOG_WRN("Config baseline_interval_sec=%d longer than baseline (%d min), clamped to %d",
                config->baseline_interval_sec, config->baseline_duration_min,
                config->baseline_duration_min * 60);
        config->baseline_interval_sec = config->baseline_duration_min * 60;
        clamped++;
    }
    if (config->burst_interval_sec >
        (uint32_t)config->burst_duration_min * 60) {
        LOG_WRN("Config burst_interval_sec=%d longer than burst (%d min), clamped to %d",
                config->burst_interval_sec, config->burst_duration_min,
                config->burst_duration_min * 60);
        config->burst_interval_sec = config->burst_duration_min * 60;
        clamped++;
    }

    /* Servo */
    clamped += clamp_u16("servo_open_us",
                         &config->servo_open_us,
                         CONFIG_MIN_SERVO_US,
                         CONFIG_MAX_SERVO_US);
    clamped += clamp_u16("servo_closed_us",
                         &config->servo_closed_us,
                         CONFIG_MIN_SERVO_US,
                         CONFIG_MAX_SERVO_US);
    clamped += clamp_u16("servo_rest_us",
                         &config->servo_rest_us,
                         CONFIG_MIN_SERVO_US,
                         CONFIG_MAX_SERVO_US);
    if (config->servo_rest_enabled > 1) {
        LOG_WRN("  servo_rest_enabled clamped: %d -> 1", config->servo_rest_enabled);
        config->servo_rest_enabled = 1;
        clamped++;
    }
    /* servo_move_duration_ms: 0 = instant move (servo.c scales the settle
     * time with the pulse delta). Nonzero slews get only the base settle,
     * so they must last at least the worst-case travel time. */
    if (config->servo_move_duration_ms != 0) {
        clamped += clamp_u16("servo_move_duration_ms",
                             &config->servo_move_duration_ms,
                             CONFIG_MIN_SERVO_MOVE_DURATION_MS,
                             CONFIG_MAX_SERVO_MOVE_DURATION_MS);
    }

    /* Chamber */
    clamped += clamp_u16("chamber_volume_ml",
                         &config->chamber_volume_ml,
                         CONFIG_MIN_CHAMBER_VOLUME_ML,
                         CONFIG_MAX_CHAMBER_VOLUME_ML);
    clamped += clamp_u16("chamber_area_cm2",
                         &config->chamber_area_cm2,
                         CONFIG_MIN_CHAMBER_AREA_CM2,
                         CONFIG_MAX_CHAMBER_AREA_CM2);

    /* Start mode (uint8, not uint16 — inline clamp) */
    if (config->start_mode > 1) {
        LOG_WRN("Config start_mode=%d above maximum, clamped to 1",
                config->start_mode);
        config->start_mode = 1;
        clamped++;
    }

    /* Live readings stream cadence */
    clamped += clamp_u16("live_readings_interval_sec",
                         &config->live_readings_interval_sec,
                         CONFIG_MIN_LIVE_READINGS_INTERVAL_SEC,
                         CONFIG_MAX_LIVE_READINGS_INTERVAL_SEC);

    /* Idle timeout: 0 = disabled, otherwise [60, 3600] */
    if (config->idle_timeout_sec != 0 &&
        (config->idle_timeout_sec < CONFIG_MIN_IDLE_TIMEOUT_SEC ||
         config->idle_timeout_sec > CONFIG_MAX_IDLE_TIMEOUT_SEC)) {
        LOG_WRN("Config idle_timeout_sec=%d out of range, reset to default %d",
                config->idle_timeout_sec, CONFIG_DEFAULT_IDLE_TIMEOUT_SEC);
        config->idle_timeout_sec = CONFIG_DEFAULT_IDLE_TIMEOUT_SEC;
        clamped++;
    }

    /* ble_phy: only coded_s8 is implemented. Anything else (the removed
     * "coded_s2", the never-built "legacy_1m", or garbage) resets to
     * coded_s8, so a card still holding coded_s2 keeps advertising exactly
     * as before (coded_s2 always used the S8 options). */
    if (strcmp(config->ble_phy, "coded_s8") != 0) {
        LOG_WRN("Config ble_phy=\"%s\" unsupported, reset to %s",
                config->ble_phy, CONFIG_DEFAULT_BLE_PHY);
        strncpy(config->ble_phy, CONFIG_DEFAULT_BLE_PHY,
                sizeof(config->ble_phy) - 1);
        config->ble_phy[sizeof(config->ble_phy) - 1] = '\0';
        clamped++;
    }

    /* ble_passkey must be exactly six ASCII digits, the same rule the BLE
     * write path enforces. config.txt is hand-editable, so anything else
     * (too short, too long and cut to 7 chars, letters) falls back to the
     * default; the value itself is not logged. */
    bool passkey_ok = strlen(config->ble_passkey) == 6;
    for (int i = 0; passkey_ok && i < 6; i++) {
        passkey_ok = config->ble_passkey[i] >= '0' && config->ble_passkey[i] <= '9';
    }
    if (!passkey_ok) {
        LOG_WRN("Config ble_passkey is not six digits, reset to the default passkey");
        strncpy(config->ble_passkey, CONFIG_DEFAULT_BLE_PASSKEY,
                sizeof(config->ble_passkey) - 1);
        config->ble_passkey[sizeof(config->ble_passkey) - 1] = '\0';
        clamped++;
    }

    /* last_collected must not exceed the number of cycles on disk — the
     * same rule the BLE write path enforces (write_last_collected rejects
     * cycle_num > storage_get_cycle_count()). The cycle index is built
     * before config_validate() runs at boot. Skipped while the index is
     * unbuilt: cycle_count would be cycles-since-boot and the bookmark
     * would be clamped to 0. */
    uint32_t cycle_count = storage_get_cycle_count();
    if (storage_index_built() && config->last_collected > cycle_count) {
        LOG_WRN("Config last_collected=%u exceeds cycle count %u, clamped",
                config->last_collected, cycle_count);
        config->last_collected = cycle_count;
        clamped++;
    }

    if (clamped > 0) {
        LOG_WRN("Config validation: %d field(s) clamped to safe range", clamped);
    }

    return clamped;
}

bool config_validate_invariants(const struct fluxbot_config *config)
{
    /* Verify intervals nonzero before computing derived counts */
    if (config->baseline_interval_sec < CONFIG_MIN_BASELINE_INTERVAL_SEC) {
        LOG_ERR("baseline_interval_sec (%d) must be >= %d",
                config->baseline_interval_sec,
                CONFIG_MIN_BASELINE_INTERVAL_SEC);
        return false;
    }
    if (config->burst_interval_sec < CONFIG_MIN_BURST_INTERVAL_SEC) {
        LOG_ERR("burst_interval_sec must be >= %d",
                CONFIG_MIN_BURST_INTERVAL_SEC);
        return false;
    }

    if (config->baseline_duration_min + config->burst_duration_min
        > config->wake_interval_min) {
        LOG_ERR("Durations (%d+%d) exceed wake interval (%d)",
                config->baseline_duration_min,
                config->burst_duration_min,
                config->wake_interval_min);
        return false;
    }
    if (config->wake_interval_min == 0
        || 1440 % config->wake_interval_min != 0) {
        LOG_ERR("wake_interval_min (%d) must divide evenly into 1440",
                config->wake_interval_min);
        return false;
    }

    uint32_t baseline_count = (uint32_t)config->baseline_duration_min * 60
                              / config->baseline_interval_sec;
    uint32_t burst_count = (uint32_t)config->burst_duration_min * 60
                           / config->burst_interval_sec;

    if (baseline_count == 0 || burst_count == 0) {
        LOG_ERR("Phase yields no samples (baseline %u, burst %u)",
                baseline_count, burst_count);
        return false;
    }
    if (baseline_count > MAX_BASELINE_SAMPLES) {
        LOG_ERR("Baseline count %u exceeds max %d",
                baseline_count, MAX_BASELINE_SAMPLES);
        return false;
    }
    if (burst_count > MAX_BURST_SAMPLES) {
        LOG_ERR("Burst count %u exceeds max %d",
                burst_count, MAX_BURST_SAMPLES);
        return false;
    }
    if (config->cycle_offset_min >= config->wake_interval_min) {
        LOG_ERR("cycle_offset_min (%d) must be < wake_interval_min (%d)",
                config->cycle_offset_min, config->wake_interval_min);
        return false;
    }
    return true;
}

static uint8_t geometry_field(uint8_t unit_set, uint8_t unit_bit,
                              uint8_t in_file, uint8_t file_bit,
                              uint16_t own, uint16_t file_val,
                              uint16_t compiled, uint16_t *out)
{
    if (unit_set & unit_bit) {
        *out = own;
        return GEOMETRY_SOURCE_UNIT;
    }
    if (in_file & file_bit) {
        *out = file_val;
        return GEOMETRY_SOURCE_FILE;
    }
    *out = compiled;
    return GEOMETRY_SOURCE_NOT_SET;
}

void config_effective_geometry(const struct fluxbot_config *config,
                               struct chamber_geometry *out)
{
    uint16_t own_vol, own_area;
    uint8_t set;

    unit_geometry_get(&own_vol, &own_area, &set);
    uint8_t vs = geometry_field(set, UNIT_GEOM_VOLUME,
                                config->geometry_in_file, GEOMETRY_IN_FILE_VOLUME,
                                own_vol, config->chamber_volume_ml,
                                CONFIG_DEFAULT_CHAMBER_VOLUME_ML, &out->volume_ml);
    uint8_t as = geometry_field(set, UNIT_GEOM_AREA,
                                config->geometry_in_file, GEOMETRY_IN_FILE_AREA,
                                own_area, config->chamber_area_cm2,
                                CONFIG_DEFAULT_CHAMBER_AREA_CM2, &out->area_cm2);
    out->source = MIN(vs, as);
}

uint32_t config_settings_hash(const struct fluxbot_config *config)
{
    struct chamber_geometry geo;

    config_effective_geometry(config, &geo);
    const uint16_t nums[] = {
        config->wake_interval_min,
        config->baseline_duration_min,
        config->baseline_interval_sec,
        config->burst_duration_min,
        config->burst_interval_sec,
        geo.volume_ml,
        geo.area_cm2,
    };
    uint8_t buf[sizeof(nums) + 2 * CONFIG_ID_MAX_LEN];
    size_t pos = 0;

    for (size_t i = 0; i < ARRAY_SIZE(nums); i++) {
        sys_put_le16(nums[i], &buf[pos]);
        pos += 2;
    }
    size_t n = strnlen(config->device_id, CONFIG_ID_MAX_LEN - 1);
    memcpy(&buf[pos], config->device_id, n);
    pos += n;
    buf[pos++] = 0;
    n = strnlen(config->site_id, CONFIG_ID_MAX_LEN - 1);
    memcpy(&buf[pos], config->site_id, n);
    pos += n;
    buf[pos++] = 0;
    return crc32_ieee(buf, pos);
}
