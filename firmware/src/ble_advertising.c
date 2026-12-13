/* SPDX-License-Identifier: MIT */
/*
 * Fluxbot - BLE Advertising
 *
 * Extended advertising + PHY selection + manufacturer data builder.
 * Was previously inline in ble_service.c.
 */

#include <zephyr/kernel.h>
#include <zephyr/logging/log.h>
#include <zephyr/bluetooth/bluetooth.h>
#include <zephyr/bluetooth/gap.h>
#include <zephyr/bluetooth/uuid.h>
#include <zephyr/app_version.h>
#include <string.h>

#include "ble_advertising.h"
#include "alarm.h"
#include "config.h"
#include "cycle.h"
#include "power.h"
#include "storage.h"

LOG_MODULE_REGISTER(ble_adv, LOG_LEVEL_INF);

/* Service UUID (must match ble_service.c) */
#ifndef BT_UUID_FLUXBOT_SVC_VAL
#define BT_UUID_FLUXBOT_SVC_VAL \
    BT_UUID_128_ENCODE(0x464C5558, 0x0001, 0x1000, 0x8000, 0x00805F9B34FB)
#endif

static uint8_t mfg_data[15];
static struct bt_data ad_data[3];  /* Flags, name, manufacturer data */
static struct bt_data sd_data[1];  /* Service UUID in scan response */

#if defined(CONFIG_BT_EXT_ADV)
static struct bt_le_ext_adv *ext_adv;
#endif

static bool advertising;

extern bool main_config_loaded(void);

/* Operational mode enum shared by the advert mode byte (mfg_data[10]) and
 * the Status characteristic (0x000B). Precedence: low battery first (most
 * urgent), then running on RAM defaults (config never loaded — current and
 * actionable), then last-cycle errors. */
uint8_t ble_device_mode(uint8_t last_cycle_status_flags, uint16_t batt)
{
    uint8_t mode = BLE_MODE_NORMAL;

    if (last_cycle_status_flags & (STATUS_SENSOR_ERROR |
                                   STATUS_LID_CLOSE_FAILED |
                                   STATUS_LID_OPEN_FAILED |
                                   STATUS_SD_ERROR)) {
        mode = BLE_MODE_ERROR;
    }
    if (!main_config_loaded()) {
        mode = BLE_MODE_DEFAULTS;
    }
    if (power_battery_present(batt) && batt < BATTERY_WARNING_MV) {
        mode = BLE_MODE_LOW_POWER;
    }
    return mode;
}

static void build_adv_data(const struct fluxbot_config *cfg,
                           uint8_t last_cycle_status_flags,
                           uint8_t last_cycle_ext_flags)
{
    ARG_UNUSED(last_cycle_ext_flags);

    /* Manufacturer data */
    mfg_data[0] = 0xFF;    /* Vendor ID low (custom) */
    mfg_data[1] = 0xFF;    /* Vendor ID high (custom) */
    mfg_data[2] = 0x02;    /* Advert format version (2: full version in bytes 12-14) */
    /* Device ID hash (simple 2-byte hash) */
    uint16_t id_hash = 0;
    for (const char *p = cfg->device_id; *p; p++) {
        id_hash = (id_hash << 5) + id_hash + *p;
    }
    mfg_data[3] = id_hash & 0xFF;
    mfg_data[4] = (id_hash >> 8) & 0xFF;
    /* Legacy packed version, unchanged so format-1 parsers read what they
     * always read: a minor version above 15 spills into the major nibble
     * (0.19 reads as 1.3). Format-2 parsers use bytes 12-14 instead. */
    mfg_data[5] = (uint8_t)((APP_VERSION_MAJOR << 4) | APP_VERSION_MINOR);
    /* Battery: scale 8–13V to 0–255 */
    uint16_t batt = power_get_battery_mv_reported();
    if (power_battery_present(batt)) {
        int scaled = ((int)batt - 8000) * 255 / 5000;
        if (scaled < 0) scaled = 0;
        if (scaled > 255) scaled = 255;
        mfg_data[6] = (uint8_t)scaled;
    } else {
        mfg_data[6] = 0;
    }
    mfg_data[7] = last_cycle_status_flags;  /* Last cycle status flags */
    /* Cycle count (uint16 truncated) */
    uint32_t cycles = storage_get_cycle_count();
    mfg_data[8] = cycles & 0xFF;
    mfg_data[9] = (cycles >> 8) & 0xFF;
    /* Mode byte: reflect actual device state */
    mfg_data[10] = ble_device_mode(last_cycle_status_flags, batt);
    /* Sticky data-loss alarm flags (alarm.h); 0 = none. Separate from the
     * mode byte so low battery can't mask it. */
    mfg_data[11] = alarm_flags();
    /* Format 2: firmware version, one byte each. */
    mfg_data[12] = APP_VERSION_MAJOR;
    mfg_data[13] = APP_VERSION_MINOR;
    mfg_data[14] = APP_PATCHLEVEL;

    /* Build advertising data array */
    ad_data[0] = (struct bt_data)BT_DATA_BYTES(BT_DATA_FLAGS,
                    (BT_LE_AD_GENERAL | BT_LE_AD_NO_BREDR));
    ad_data[1] = (struct bt_data)BT_DATA(BT_DATA_NAME_COMPLETE,
                    cfg->device_id, strlen(cfg->device_id));
    ad_data[2] = (struct bt_data)BT_DATA(BT_DATA_MANUFACTURER_DATA,
                    mfg_data, sizeof(mfg_data));

    /* Scan response: service UUID */
    sd_data[0] = (struct bt_data)BT_DATA_BYTES(BT_DATA_UUID128_ALL,
                    BT_UUID_FLUXBOT_SVC_VAL);
}

int ble_advertising_start(const struct fluxbot_config *config,
                          uint8_t last_cycle_status_flags,
                          uint8_t last_cycle_ext_flags)
{
    if (advertising) {
        return 0;
    }

    const struct fluxbot_config *cfg = config;

    build_adv_data(cfg, last_cycle_status_flags, last_cycle_ext_flags);

    int ret;

    /*
     * Extended advertising on Coded PHY S8 (125 kbps, 4x range), the only
     * PHY built. config_validate() resets any other ble_phy value to
     * coded_s8, so nothing else reaches here.
     */
#if defined(CONFIG_BT_EXT_ADV)
    /* Clean up stale adv set from previous BLE session */
    if (ext_adv) {
        bt_le_ext_adv_stop(ext_adv);
        bt_le_ext_adv_delete(ext_adv);
        ext_adv = NULL;
    }

    /* Extended advertising for Coded PHY */

    uint32_t adv_options = BT_LE_ADV_OPT_CONN |
                           BT_LE_ADV_OPT_EXT_ADV |
                           BT_LE_ADV_OPT_CODED;

    LOG_INF("PHY: Coded S8");

    struct bt_le_adv_param ext_param = BT_LE_ADV_PARAM_INIT(
        adv_options,
        BT_GAP_ADV_SLOW_INT_MIN,   /* ~1 second */
        BT_GAP_ADV_SLOW_INT_MAX,
        NULL
    );

    ret = bt_le_ext_adv_create(&ext_param, NULL, &ext_adv);
    if (ret) {
        LOG_ERR("Extended adv create failed: %d", ret);
        ext_adv = NULL;
        return ret;
    }

    ret = bt_le_ext_adv_set_data(ext_adv,
                                 ad_data, ARRAY_SIZE(ad_data),
                                 NULL, 0);
    if (ret) {
        LOG_ERR("Extended adv set data failed: %d", ret);
        bt_le_ext_adv_delete(ext_adv);
        ext_adv = NULL;
        return ret;
    }

    ret = bt_le_ext_adv_start(ext_adv,
                              BT_LE_EXT_ADV_START_DEFAULT);
    if (ret) {
        LOG_ERR("Extended adv start failed: %d", ret);
        bt_le_ext_adv_delete(ext_adv);
        ext_adv = NULL;
        return ret;
    }

    advertising = true;
    LOG_INF("BLE advertising started (Coded PHY)");
    return 0;
#else
    LOG_ERR("Extended advertising not configured (CONFIG_BT_EXT_ADV required)");
    return -ENOTSUP;
#endif /* CONFIG_BT_EXT_ADV */
}

void ble_advertising_stop(void)
{
    if (!advertising) {
        return;
    }

#if defined(CONFIG_BT_EXT_ADV)
    if (ext_adv) {
        bt_le_ext_adv_stop(ext_adv);
        bt_le_ext_adv_delete(ext_adv);
        ext_adv = NULL;
    }
#else
    bt_le_adv_stop();
#endif
    advertising = false;
    LOG_INF("BLE advertising stopped");
}
