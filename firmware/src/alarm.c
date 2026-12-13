/* SPDX-License-Identifier: MIT */
/*
 * Fluxbot - Data-loss alarm and data-file marker
 *
 * Five settings keys under "flux/":
 *   flux/alarm  struct alarm_state: flags, lost-cycle count, first-alarm time
 *   flux/df     struct df_marker: identity of the last data file seen
 *   flux/dfmax  u32: the highest created_timestamp of any data file this
 *               unit created or adopted; never cleared, so a new file's
 *               created_timestamp never repeats an earlier one
 *   flux/smark  struct smark: the measurement-settings marker (hash, the
 *               start of the first cycle under it, flags)
 *   flux/unit   struct unit_store: the unit's own chamber geometry, one
 *               set bit per field
 *
 * Writes happen only when a value changes, so a healthy unit writes flux/df
 * once per data file and never writes flux/alarm. A failing unit writes
 * flux/alarm at most once per lost cycle.
 *
 * alarm_init() loads only this subtree, early in boot: storage opens the
 * data file before ble_service_init() runs the full settings_load().
 */

#include <zephyr/kernel.h>
#include <zephyr/logging/log.h>
#include <zephyr/settings/settings.h>
#include <string.h>

#include "alarm.h"
#include "rtc.h"

LOG_MODULE_REGISTER(alarm, LOG_LEVEL_INF);

struct alarm_state {
    uint8_t  flags;
    uint32_t lost_cycles;
    uint32_t first_ts;
} __packed;

struct df_marker {
    uint32_t created_ts;
    uint32_t id_hash;
} __packed;

static struct alarm_state state;
static struct df_marker marker;
static bool marker_valid;
static uint32_t df_max;

struct smark {
    uint32_t hash;
    uint32_t since;
    uint8_t  flags;    /* SMARK_SINCE_VALID, SMARK_SINCE_RTC */
} __packed;

/* Written under alarm_lock; the copy is also guarded by smark_spin so the
 * BT RX thread reads it without waiting on a flash write. */
static struct smark smark;
static bool smark_valid;
static struct k_spinlock smark_spin;

struct unit_store {
    uint16_t volume_ml;
    uint16_t area_cm2;
    uint8_t  set;      /* UNIT_GEOM_VOLUME, UNIT_GEOM_AREA */
} __packed;

/* Written under alarm_lock; copy guarded by unit_spin, as smark. */
static struct unit_store unit;
static struct k_spinlock unit_spin;

K_MUTEX_DEFINE(alarm_lock);

static int alarm_settings_set(const char *key, size_t len,
                              settings_read_cb read_cb, void *cb_arg)
{
    const char *next;

    if (settings_name_steq(key, "alarm", &next) && !next) {
        if (len != sizeof(state)) {
            return -EINVAL;
        }
        return read_cb(cb_arg, &state, sizeof(state)) < 0 ? -EIO : 0;
    }
    if (settings_name_steq(key, "df", &next) && !next) {
        if (len != sizeof(marker)) {
            return -EINVAL;
        }
        if (read_cb(cb_arg, &marker, sizeof(marker)) < 0) {
            return -EIO;
        }
        marker_valid = true;
        return 0;
    }
    if (settings_name_steq(key, "smark", &next) && !next) {
        if (len != sizeof(smark)) {
            return -EINVAL;
        }
        if (read_cb(cb_arg, &smark, sizeof(smark)) < 0) {
            return -EIO;
        }
        smark_valid = true;
        return 0;
    }
    if (settings_name_steq(key, "unit", &next) && !next) {
        struct unit_store u;

        if (len != sizeof(u)) {
            return -EINVAL;
        }
        if (read_cb(cb_arg, &u, sizeof(u)) < 0) {
            return -EIO;
        }
        u.set &= UNIT_GEOM_VOLUME | UNIT_GEOM_AREA;
        unit = u;
        return 0;
    }
    if (settings_name_steq(key, "dfmax", &next) && !next) {
        if (len != sizeof(df_max)) {
            return -EINVAL;
        }
        if (read_cb(cb_arg, &df_max, sizeof(df_max)) < 0) {
            return -EIO;
        }
        if (df_max > DF_CREATED_TS_MAX) {
            df_max = 0;   /* written before the ceiling existed: ignore */
        }
        return 0;
    }
    return -ENOENT;
}

SETTINGS_STATIC_HANDLER_DEFINE(flux, "flux", NULL, alarm_settings_set, NULL, NULL);

static void save_state(void)
{
    int ret = settings_save_one("flux/alarm", &state, sizeof(state));

    if (ret) {
        LOG_ERR("Alarm save failed: %d", ret);
    }
}

int alarm_init(void)
{
    int ret = settings_subsys_init();

    if (ret) {
        LOG_ERR("Settings init failed: %d", ret);
        return ret;
    }

    k_mutex_lock(&alarm_lock, K_FOREVER);
    ret = settings_load_subtree("flux");
    k_mutex_unlock(&alarm_lock);
    if (ret) {
        LOG_ERR("Alarm load failed: %d", ret);
        return ret;
    }

    if (state.flags) {
        LOG_WRN("Alarm latched: flags=0x%02x lost_cycles=%u since %u",
                state.flags, state.lost_cycles, state.first_ts);
    }
    LOG_INF("Data file marker: %s", marker_valid ? "set" : "none");
    return 0;
}

void alarm_raise(uint8_t flags)
{
    k_mutex_lock(&alarm_lock, K_FOREVER);
    if ((state.flags | flags) != state.flags) {
        if (state.flags == 0) {
            state.first_ts = (uint32_t)rtc_get_timestamp();
        }
        state.flags |= flags;
        LOG_WRN("Alarm raised: flags=0x%02x", state.flags);
        save_state();
    }
    k_mutex_unlock(&alarm_lock);
}

void alarm_cycles_lost(uint32_t n)
{
    if (n == 0) {
        return;
    }

    k_mutex_lock(&alarm_lock, K_FOREVER);
    if (state.flags == 0) {
        state.first_ts = (uint32_t)rtc_get_timestamp();
    }
    state.flags |= ALARM_CYCLES_DROPPED;
    state.lost_cycles += n;
    LOG_WRN("Alarm: %u cycle(s) lost, %u total", n, state.lost_cycles);
    save_state();
    k_mutex_unlock(&alarm_lock);
}

void alarm_ack(void)
{
    k_mutex_lock(&alarm_lock, K_FOREVER);
    if (state.flags || state.lost_cycles || state.first_ts) {
        LOG_INF("Alarm acknowledged (flags=0x%02x lost_cycles=%u)",
                state.flags, state.lost_cycles);
        memset(&state, 0, sizeof(state));
        save_state();
    }
    k_mutex_unlock(&alarm_lock);
}

uint8_t alarm_flags(void)
{
    return state.flags;
}

uint32_t alarm_lost_cycles(void)
{
    return state.lost_cycles;
}

uint32_t alarm_first_ts(void)
{
    return state.first_ts;
}

bool alarm_marker_get(uint32_t *created_ts, uint32_t *id_hash)
{
    k_mutex_lock(&alarm_lock, K_FOREVER);
    bool valid = marker_valid;

    if (valid) {
        *created_ts = marker.created_ts;
        *id_hash = marker.id_hash;
    }
    k_mutex_unlock(&alarm_lock);
    return valid;
}

uint32_t alarm_df_max(void)
{
    k_mutex_lock(&alarm_lock, K_FOREVER);
    /* Before the first 0.21.0 save, the last marker stands in for the max. */
    uint32_t v = MAX(df_max, (marker_valid && marker.created_ts <= DF_CREATED_TS_MAX)
                             ? marker.created_ts : 0U);
    k_mutex_unlock(&alarm_lock);
    return v;
}

void alarm_marker_set(uint32_t created_ts, uint32_t id_hash)
{
    k_mutex_lock(&alarm_lock, K_FOREVER);
    if (created_ts > df_max && created_ts <= DF_CREATED_TS_MAX) {
        df_max = created_ts;
        int ret = settings_save_one("flux/dfmax", &df_max, sizeof(df_max));

        if (ret) {
            LOG_ERR("Data file max-created save failed: %d", ret);
        }
    }
    if (!marker_valid || marker.created_ts != created_ts || marker.id_hash != id_hash) {
        marker.created_ts = created_ts;
        marker.id_hash = id_hash;
        marker_valid = true;
        int ret = settings_save_one("flux/df", &marker, sizeof(marker));

        if (ret) {
            LOG_ERR("Data file marker save failed: %d", ret);
        } else {
            LOG_INF("Data file marker set (created %u)", created_ts);
        }
    }
    k_mutex_unlock(&alarm_lock);
}

void alarm_marker_clear(void)
{
    k_mutex_lock(&alarm_lock, K_FOREVER);
    if (marker_valid) {
        marker_valid = false;
        (void)settings_delete("flux/df");
        LOG_INF("Data file marker cleared");
    }
    k_mutex_unlock(&alarm_lock);
}

/* Caller holds alarm_lock. */
static void smark_store(const struct smark *m)
{
    k_spinlock_key_t key = k_spin_lock(&smark_spin);
    smark = *m;
    smark_valid = true;
    k_spin_unlock(&smark_spin, key);

    int ret = settings_save_one("flux/smark", m, sizeof(*m));

    if (ret) {
        LOG_ERR("Settings marker save failed: %d", ret);
    }
}

void alarm_smark_note(uint32_t hash)
{
    k_mutex_lock(&alarm_lock, K_FOREVER);
    if (!smark_valid || smark.hash != hash) {
        struct smark m = { .hash = hash };

        LOG_INF("Measurement settings marker 0x%08x (was %s0x%08x): first "
                "cycle time pending", hash, smark_valid ? "" : "none, ",
                smark_valid ? smark.hash : 0U);
        smark_store(&m);
    }
    k_mutex_unlock(&alarm_lock);
}

void alarm_smark_cycle_start(uint32_t start_ts, bool rtc_valid)
{
    k_mutex_lock(&alarm_lock, K_FOREVER);
    if (smark_valid && !(smark.flags & SMARK_SINCE_VALID)) {
        struct smark m = smark;

        m.since = start_ts;
        m.flags = SMARK_SINCE_VALID | (rtc_valid ? SMARK_SINCE_RTC : 0);
        LOG_INF("Settings marker 0x%08x: first cycle at %u%s", m.hash,
                start_ts, rtc_valid ? "" : " (RTC not set)");
        smark_store(&m);
    }
    k_mutex_unlock(&alarm_lock);
}

bool alarm_smark_get(uint32_t *hash, uint32_t *since, uint8_t *flags)
{
    k_spinlock_key_t key = k_spin_lock(&smark_spin);
    bool valid = smark_valid;

    *hash = smark.hash;
    *since = smark.since;
    *flags = smark.flags;
    k_spin_unlock(&smark_spin, key);
    return valid;
}

void unit_geometry_get(uint16_t *volume_ml, uint16_t *area_cm2, uint8_t *set)
{
    k_spinlock_key_t key = k_spin_lock(&unit_spin);

    *set = unit.set;
    *volume_ml = (unit.set & UNIT_GEOM_VOLUME) ? unit.volume_ml : 0;
    *area_cm2 = (unit.set & UNIT_GEOM_AREA) ? unit.area_cm2 : 0;
    k_spin_unlock(&unit_spin, key);
}

/* Caller holds alarm_lock. */
static int unit_store_save(const struct unit_store *u)
{
    int ret = settings_save_one("flux/unit", u, sizeof(*u));

    if (ret) {
        LOG_ERR("Unit geometry save failed: %d", ret);
        return ret;
    }
    k_spinlock_key_t key = k_spin_lock(&unit_spin);
    unit = *u;
    k_spin_unlock(&unit_spin, key);
    return 0;
}

int unit_geometry_set(uint8_t field, uint16_t value)
{
    int ret = 0;

    if (field != UNIT_GEOM_VOLUME && field != UNIT_GEOM_AREA) {
        return -EINVAL;
    }
    k_mutex_lock(&alarm_lock, K_FOREVER);
    struct unit_store u = unit;
    uint16_t cur = (field == UNIT_GEOM_VOLUME) ? u.volume_ml : u.area_cm2;

    if (!(u.set & field) || cur != value) {
        if (field == UNIT_GEOM_VOLUME) {
            u.volume_ml = value;
        } else {
            u.area_cm2 = value;
        }
        u.set |= field;
        ret = unit_store_save(&u);
        if (ret == 0) {
            LOG_INF("Unit's own chamber %s set: %u", field == UNIT_GEOM_VOLUME
                    ? "volume (mL)" : "area (cm2)", value);
        }
    }
    k_mutex_unlock(&alarm_lock);
    return ret;
}

int unit_geometry_clear(void)
{
    k_mutex_lock(&alarm_lock, K_FOREVER);
    int ret = settings_delete("flux/unit");

    if (ret == 0) {
        k_spinlock_key_t key = k_spin_lock(&unit_spin);
        memset(&unit, 0, sizeof(unit));
        k_spin_unlock(&unit_spin, key);
        LOG_INF("Unit's own chamber geometry cleared");
    } else {
        LOG_ERR("Unit geometry clear failed: %d", ret);
    }
    k_mutex_unlock(&alarm_lock);
    return ret;
}
