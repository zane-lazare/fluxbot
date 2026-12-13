/* SPDX-License-Identifier: MIT */
/*
 * Fluxbot - CO2 calibration record (see cal_log.h)
 *
 * Settings key "fcal/last" holds the latest struct cal_record. It is written
 * once per calibration, so the flash cost is negligible. The SD history is
 * one CSV line per calibration in CALLOG.CSV, appended by the storage
 * thread (storage_append_cal_log); it is never rewritten.
 */

#include <zephyr/kernel.h>
#include <zephyr/logging/log.h>
#include <zephyr/settings/settings.h>
#include <stdio.h>
#include <string.h>

#include "cal_log.h"
#include "storage.h"

LOG_MODULE_REGISTER(cal_log, LOG_LEVEL_INF);

BUILD_ASSERT(sizeof(struct cal_record) == CAL_RECORD_SIZE,
             "cal_record layout is part of the BLE contract (0x002B)");

static struct cal_record last;
K_MUTEX_DEFINE(cal_lock);

static int cal_settings_set(const char *key, size_t len,
                            settings_read_cb read_cb, void *cb_arg)
{
    const char *next;

    if (settings_name_steq(key, "last", &next) && !next) {
        struct cal_record rec;

        if (len != sizeof(rec)) {
            return -EINVAL;
        }
        if (read_cb(cb_arg, &rec, sizeof(rec)) < 0) {
            return -EIO;
        }
        k_mutex_lock(&cal_lock, K_FOREVER);
        last = rec;
        k_mutex_unlock(&cal_lock);
        return 0;
    }
    return -ENOENT;
}

SETTINGS_STATIC_HANDLER_DEFINE(fcal, "fcal", NULL, cal_settings_set, NULL, NULL);

void cal_log_get(struct cal_record *out)
{
    k_mutex_lock(&cal_lock, K_FOREVER);
    *out = last;
    k_mutex_unlock(&cal_lock);
}

int cal_log_store(const struct cal_record *rec)
{
    int first_err = 0;

    k_mutex_lock(&cal_lock, K_FOREVER);
    last = *rec;
    k_mutex_unlock(&cal_lock);

    int ret = settings_save_one("fcal/last", rec, sizeof(*rec));
    if (ret) {
        LOG_ERR("Calibration record save failed: %d", ret);
        first_err = ret;
    }

    /* time_utc_s,kind,result,co2_before_ppm,co2_after_ppm,pressure_hpa,
     * temperature_c,flags,firmware */
    char line[96];
    int t = rec->temperature;
    unsigned int t_abs = (unsigned int)(t < 0 ? -t : t);
    snprintf(line, sizeof(line),
             "%u,%s,%u,%u,%u,%u.%u,%s%u.%02u,0x%02x,%u.%u.%u\n",
             rec->timestamp,
             rec->kind == CAL_KIND_FACTORY ? "factory_restore" : "background",
             rec->result, rec->co2_before, rec->co2_after,
             rec->pressure / 10U, rec->pressure % 10U,
             t < 0 ? "-" : "", t_abs / 100U, t_abs % 100U,
             rec->flags, rec->fw_major, rec->fw_minor, rec->fw_patch);
    ret = storage_append_cal_log(line);
    if (ret) {
        LOG_ERR("Calibration log append failed: %d", ret);
        if (!first_err) {
            first_err = ret;
        }
    }

    LOG_INF("Calibration recorded: kind=%u result=%u co2 %u -> %u ppm, "
            "P=%u.%u hPa", rec->kind, rec->result, rec->co2_before,
            rec->co2_after, rec->pressure / 10U, rec->pressure % 10U);
    return first_err;
}
