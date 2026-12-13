/* SPDX-License-Identifier: MIT */
/*
 * Fluxbot - BLE Service
 *
 * GATT service with characteristics for device management,
 * data transfer, live readings, and servo calibration.
 *
 * Threading: GATT callbacks run in the Zephyr BLE RX thread or
 * system workqueue. Reads are fast (return cached values).
 * Writes that need hardware access (servo, time sync) are
 * dispatched via callbacks to the appropriate module.
 */

#include <zephyr/kernel.h>
#include <zephyr/logging/log.h>
#include <zephyr/bluetooth/bluetooth.h>
#include <zephyr/bluetooth/conn.h>
#include <zephyr/bluetooth/gatt.h>
#include <zephyr/bluetooth/uuid.h>
#include <zephyr/bluetooth/gap.h>
#include <zephyr/settings/settings.h>
#include <string.h>
#include <stdlib.h>

#include "ble_service.h"
#include "app_event.h"
#include "config.h"
#include <zephyr/sys/byteorder.h>
#include "storage.h"
#include "cycle.h"
#include "sensors.h"
#include "co2_sensor.h"
#include "servo.h"
#include "rtc.h"
#include "cal_log.h"
#include "power.h"
#include "ble_advertising.h"
#include "ble_transfer.h"
#include "alarm.h"

LOG_MODULE_REGISTER(ble_svc, LOG_LEVEL_INF);

/* ============================================
 * UUIDs
 * Base: 464C5558-xxxx-1000-8000-00805F9B34FB
 * (464C5558 = "FLUX" in ASCII hex)
 * ============================================ */

/* Service UUID: 464C5558-0001-1000-8000-00805F9B34FB */
#define BT_UUID_FLUXBOT_SVC_VAL \
    BT_UUID_128_ENCODE(0x464C5558, 0x0001, 0x1000, 0x8000, 0x00805F9B34FB)

/* Macro for characteristic UUIDs — varies the second group */
#define FLUX_UUID(suffix) \
    BT_UUID_128_ENCODE(0x464C5558, suffix, 0x1000, 0x8000, 0x00805F9B34FB)

#include <zephyr/app_version.h>

static struct bt_uuid_128 uuid_svc       = BT_UUID_INIT_128(BT_UUID_FLUXBOT_SVC_VAL);
static struct bt_uuid_128 uuid_device_id = BT_UUID_INIT_128(FLUX_UUID(0x0002));
static struct bt_uuid_128 uuid_site_id   = BT_UUID_INIT_128(FLUX_UUID(0x0003));
static struct bt_uuid_128 uuid_battery   = BT_UUID_INIT_128(FLUX_UUID(0x0004));
static struct bt_uuid_128 uuid_cycle_cnt = BT_UUID_INIT_128(FLUX_UUID(0x0005));
static struct bt_uuid_128 uuid_last_coll = BT_UUID_INIT_128(FLUX_UUID(0x0006));
static struct bt_uuid_128 uuid_cycle_dat = BT_UUID_INIT_128(FLUX_UUID(0x0007));
static struct bt_uuid_128 uuid_cycle_req = BT_UUID_INIT_128(FLUX_UUID(0x0008));
static struct bt_uuid_128 uuid_live_read = BT_UUID_INIT_128(FLUX_UUID(0x0009));
static struct bt_uuid_128 uuid_time_sync = BT_UUID_INIT_128(FLUX_UUID(0x000A));
static struct bt_uuid_128 uuid_status    = BT_UUID_INIT_128(FLUX_UUID(0x000B));
static struct bt_uuid_128 uuid_chg_pass  = BT_UUID_INIT_128(FLUX_UUID(0x000C));
static struct bt_uuid_128 uuid_servo_pos = BT_UUID_INIT_128(FLUX_UUID(0x000D));
static struct bt_uuid_128 uuid_servo_hld = BT_UUID_INIT_128(FLUX_UUID(0x000E));
static struct bt_uuid_128 uuid_sv_open   = BT_UUID_INIT_128(FLUX_UUID(0x000F));
static struct bt_uuid_128 uuid_sv_close  = BT_UUID_INIT_128(FLUX_UUID(0x0010));
static struct bt_uuid_128 uuid_sv_rest   = BT_UUID_INIT_128(FLUX_UUID(0x0011));
static struct bt_uuid_128 uuid_wake_int  = BT_UUID_INIT_128(FLUX_UUID(0x0012));
static struct bt_uuid_128 uuid_cyc_off   = BT_UUID_INIT_128(FLUX_UUID(0x0013));
static struct bt_uuid_128 uuid_bl_dur    = BT_UUID_INIT_128(FLUX_UUID(0x0014));
static struct bt_uuid_128 uuid_bl_int    = BT_UUID_INIT_128(FLUX_UUID(0x0015));
static struct bt_uuid_128 uuid_bu_dur    = BT_UUID_INIT_128(FLUX_UUID(0x0016));
static struct bt_uuid_128 uuid_bu_int    = BT_UUID_INIT_128(FLUX_UUID(0x0017));
static struct bt_uuid_128 uuid_test_cycle = BT_UUID_INIT_128(FLUX_UUID(0x0018));
static struct bt_uuid_128 uuid_live_sample = BT_UUID_INIT_128(FLUX_UUID(0x0019));
static struct bt_uuid_128 uuid_chamber_vol  = BT_UUID_INIT_128(FLUX_UUID(0x001A));
static struct bt_uuid_128 uuid_chamber_area = BT_UUID_INIT_128(FLUX_UUID(0x001B));
static struct bt_uuid_128 uuid_co2_cal      = BT_UUID_INIT_128(FLUX_UUID(0x001C));
static struct bt_uuid_128 uuid_last_status  = BT_UUID_INIT_128(FLUX_UUID(0x001D));
static struct bt_uuid_128 uuid_device_time  = BT_UUID_INIT_128(FLUX_UUID(0x001E));
static struct bt_uuid_128 uuid_sv_open_us  = BT_UUID_INIT_128(FLUX_UUID(0x001F));
static struct bt_uuid_128 uuid_sv_close_us = BT_UUID_INIT_128(FLUX_UUID(0x0020));
static struct bt_uuid_128 uuid_sv_rest_us  = BT_UUID_INIT_128(FLUX_UUID(0x0021));
static struct bt_uuid_128 uuid_start_mode  = BT_UUID_INIT_128(FLUX_UUID(0x0022));
static struct bt_uuid_128 uuid_disconnect_reason = BT_UUID_INIT_128(FLUX_UUID(0x0023));
static struct bt_uuid_128 uuid_lid_state = BT_UUID_INIT_128(FLUX_UUID(0x0024));
static struct bt_uuid_128 uuid_servo_rest_en = BT_UUID_INIT_128(FLUX_UUID(0x0025));
static struct bt_uuid_128 uuid_servo_move_dur = BT_UUID_INIT_128(FLUX_UUID(0x0026));
static struct bt_uuid_128 uuid_live_stream = BT_UUID_INIT_128(FLUX_UUID(0x0027));
static struct bt_uuid_128 uuid_idle_timeout = BT_UUID_INIT_128(FLUX_UUID(0x0028));
static struct bt_uuid_128 uuid_alarm = BT_UUID_INIT_128(FLUX_UUID(0x0029));
static struct bt_uuid_128 uuid_identity = BT_UUID_INIT_128(FLUX_UUID(0x002A));
static struct bt_uuid_128 uuid_last_cal = BT_UUID_INIT_128(FLUX_UUID(0x002B));
static struct bt_uuid_128 uuid_data_files = BT_UUID_INIT_128(FLUX_UUID(0x002C));
static struct bt_uuid_128 uuid_power_off = BT_UUID_INIT_128(FLUX_UUID(0x002D));
static struct bt_uuid_128 uuid_new_data_file = BT_UUID_INIT_128(FLUX_UUID(0x002E));

/* ============================================
 * Module state
 * ============================================ */
static struct bt_conn *current_conn;
static bool authenticated;       /* Current connection has passkey auth */
static uint32_t passkey;

/* Cached values for fast GATT reads */
static uint16_t cached_servo_pos;
static uint8_t  cached_servo_hold;

/* Live reading state */
static bool test_cycle_active;

/* Power Off (0x002D): set by an accepted write, read by main at BLE-mode
 * exit, cleared at BLE-mode entry. Not cleared on disconnect: the request
 * is carried out after the link has gone. */
#define POWER_OFF_CODE 0xF0
static atomic_t power_off_pending = ATOMIC_INIT(0);

static bool power_off_requested(void)
{
    return atomic_get(&power_off_pending) != 0;
}
static int64_t last_live_read_time;

/* CO2 Calibrate (0x001C). The status byte values are the wire contract
 * (dev/fluxbot-uuids.json). */
#define CO2_CAL_STATUS_IDLE             0x00  /* nothing run since boot */
#define CO2_CAL_STATUS_IN_PROGRESS      0x01
#define CO2_CAL_STATUS_BG_OK            0x02  /* background cal confirmed by the sensor */
#define CO2_CAL_STATUS_FAILED           0x03  /* reason on RTT */
#define CO2_CAL_STATUS_FACTORY_RESTORED 0x04
#define CO2_CAL_CMD_BACKGROUND          0x01
#define CO2_CAL_CMD_FACTORY_RESTORE     0x02

/* Set to IN_PROGRESS by the write handler (BT RX thread), set to the
 * result by main (ble_service_co2_cal_run); read by GATT reads and the
 * live-reading paths. The kind is written before the status and the event,
 * so main reads it only after both. */
static atomic_t co2_cal_status = ATOMIC_INIT(CO2_CAL_STATUS_IDLE);
static enum co2_cal_kind co2_cal_pending_kind;

static bool co2_cal_in_progress(void)
{
    return atomic_get(&co2_cal_status) == CO2_CAL_STATUS_IN_PROGRESS;
}

/* Live Sample notification state */
static const struct bt_gatt_attr *live_sample_attr;
static bool live_sample_subscribed;

/* Disconnect Reason notification state */
static bool disconnect_reason_subscribed;
static const struct bt_gatt_attr *disconnect_reason_attr;

/* Lid State notification state */
static bool lid_state_subscribed;
static const struct bt_gatt_attr *lid_state_attr;
static uint8_t lid_state_last_notified = 0xFF;  /* sentinel — forces first notify */
static struct k_work_delayable lid_state_poll_work;
#define LID_STATE_POLL_INTERVAL_MS 250

/* Live Readings Stream notification state */
static bool live_stream_subscribed;
static const struct bt_gatt_attr *live_stream_attr;

/* Dedicated workqueue for live readings push.
 * Must not run on the system workqueue — the SoftDevice Controller
 * processes TX completion events there, and blocking it causes
 * permanent -ENOMEM from bt_gatt_notify(). */
static struct k_work_q live_stream_workq;
static K_THREAD_STACK_DEFINE(live_stream_workq_stack, 1024);
static struct k_work live_stream_push_work;
static struct k_timer live_stream_timer;

/* Last cycle status for STATUS characteristic and advertising */
static uint8_t last_cycle_status_flags;
static uint8_t last_cycle_ext_flags;

static const struct bt_gatt_attr *cycle_data_attr;  /* For notify calls */

/* External callbacks */
extern void main_on_ble_connect(void);
extern void main_on_ble_disconnect(void);
extern int main_on_config_changed(void);
extern int main_set_unit_geometry(uint8_t field, uint16_t value);
extern struct fluxbot_config *main_get_config(void);
extern bool main_config_loaded(void);
extern bool main_cycle_interrupted(void);
extern int main_end_interrupted_cycle(int32_t timeout_ms);

/* Application ATT error (0x80-0x9F): the SD card was swapped while powered
 * and the device has not yet reloaded the new card's index and config (it
 * does so at the next IDLE or BLE-mode entry with no link up). Returned
 * for config saves and cycle download requests in that window. */
#define ATT_ERR_CARD_SWAPPED 0x81

/* Map main_on_config_changed()'s result to the handler's return. -EROFS
 * (config never loaded from SD, saves disabled) is WRITE_NOT_PERMITTED so the
 * app can tell "no value will be accepted right now" from a rejected value.
 * -EIO (the value was valid but the SD card write failed, so it was not kept)
 * is UNLIKELY (0x0E), so the app can say the card failed rather than that the
 * value was wrong. */
static ssize_t config_write_result(int rc, uint16_t len)
{
    if (rc == 0) {
        return len;
    }
    if (rc == -EROFS) {
        return BT_GATT_ERR(BT_ATT_ERR_WRITE_NOT_PERMITTED);
    }
    if (rc == -EIO) {
        return BT_GATT_ERR(BT_ATT_ERR_UNLIKELY);
    }
    if (rc == -ESTALE) {
        return BT_GATT_ERR(ATT_ERR_CARD_SWAPPED);
    }
    return BT_GATT_ERR(BT_ATT_ERR_VALUE_NOT_ALLOWED);
}

/* ============================================
 * Security check helper
 * ============================================ */
static bool check_auth(struct bt_conn *conn)
{
    if (!authenticated) {
        LOG_WRN("Write rejected: not authenticated");
    }
    return authenticated;
}

/* ============================================
 * GATT Read Callbacks
 * ============================================ */

static ssize_t read_device_id(struct bt_conn *conn,
                              const struct bt_gatt_attr *attr,
                              void *buf, uint16_t len, uint16_t offset)
{
    struct fluxbot_config *cfg = main_get_config();
    return bt_gatt_attr_read(conn, attr, buf, len, offset,
                             cfg->device_id, strlen(cfg->device_id));
}

static ssize_t read_site_id(struct bt_conn *conn,
                            const struct bt_gatt_attr *attr,
                            void *buf, uint16_t len, uint16_t offset)
{
    struct fluxbot_config *cfg = main_get_config();
    return bt_gatt_attr_read(conn, attr, buf, len, offset,
                             cfg->site_id, strlen(cfg->site_id));
}

static ssize_t read_battery(struct bt_conn *conn,
                            const struct bt_gatt_attr *attr,
                            void *buf, uint16_t len, uint16_t offset)
{
    uint16_t mv = power_get_battery_mv_reported();
    return bt_gatt_attr_read(conn, attr, buf, len, offset, &mv, sizeof(mv));
}

static ssize_t read_cycle_count(struct bt_conn *conn,
                                const struct bt_gatt_attr *attr,
                                void *buf, uint16_t len, uint16_t offset)
{
    uint32_t count = storage_get_cycle_count();
    return bt_gatt_attr_read(conn, attr, buf, len, offset, &count, sizeof(count));
}

static ssize_t read_last_collected(struct bt_conn *conn,
                                   const struct bt_gatt_attr *attr,
                                   void *buf, uint16_t len, uint16_t offset)
{
    uint32_t last = storage_get_last_collected();
    return bt_gatt_attr_read(conn, attr, buf, len, offset, &last, sizeof(last));
}

/* Unpacked live reading values. Units match the wire format: temp in
 * hundredths of °C, humidity in hundredths of %, pressure in tenths of hPa. */
struct live_values {
    uint16_t co2;
    int16_t temp;
    uint16_t humidity;
    uint16_t pressure;
    uint8_t flags;
};

/* Assemble the 13-byte live reading payload.
 * Shared by read_live_reading (0x0009) and ble_service_push_live_stream (0x0027).
 * Per-sensor failures populate flag bits; -ENODEV indicates a total module
 * failure (sensors not initialised) — treat as both sensors failed so the
 * client always gets a consistent 13-byte response.
 * If `out` is non-NULL, the unpacked values are also returned to the caller
 * (used by the stream notify path for serial logging without re-reading). */
static int assemble_live_payload(uint8_t response[13], struct live_values *out)
{
    uint16_t co2;
    int16_t temp;
    uint16_t humidity, pressure;
    uint8_t flags;

    int ret = sensors_read_single(&co2, &temp, &humidity, &pressure, &flags);
    if (ret) {
        co2 = 0; temp = 0; humidity = 0; pressure = 0;
        flags = SAMPLE_FLAG_CO2_ERROR | SAMPLE_FLAG_ENV_ERROR;
    }

    memcpy(&response[0], &co2, 2);
    memcpy(&response[2], &temp, 2);
    memcpy(&response[4], &humidity, 2);
    memcpy(&response[6], &pressure, 2);
    uint32_t ts = (uint32_t)rtc_get_timestamp();
    memcpy(&response[8], &ts, 4);
    response[12] = flags;

    if (out) {
        out->co2 = co2;
        out->temp = temp;
        out->humidity = humidity;
        out->pressure = pressure;
        out->flags = flags;
    }
    return 0;
}

static ssize_t read_live_reading(struct bt_conn *conn,
                                 const struct bt_gatt_attr *attr,
                                 void *buf, uint16_t len, uint16_t offset)
{
    /* Error 0x01: mid-cycle (test cycle running) */
    /* Also while a CO2 calibration runs: the reading steps mid-cal and the
     * calibration owns the sensor until main finishes it. */
    if (test_cycle_active || co2_cal_in_progress()) {
        uint8_t err = 0x01;
        return bt_gatt_attr_read(conn, attr, buf, len, offset, &err, 1);
    }

    /* Error 0x03: rate limited (< 5 seconds since last read) */
    int64_t now = k_uptime_get();
    if (last_live_read_time > 0 && (now - last_live_read_time) < 5000) {
        uint8_t err = 0x03;
        return bt_gatt_attr_read(conn, attr, buf, len, offset, &err, 1);
    }
    last_live_read_time = now;

    /* User is on live screen — reset BLE idle timer. */
    main_post_event(EVENT_BLE_ACTIVITY);

    uint8_t response[13];
    assemble_live_payload(response, NULL);

    return bt_gatt_attr_read(conn, attr, buf, len, offset,
                             response, sizeof(response));
}

static ssize_t read_status(struct bt_conn *conn,
                           const struct bt_gatt_attr *attr,
                           void *buf, uint16_t len, uint16_t offset)
{
    uint8_t status = ble_device_mode(last_cycle_status_flags,
                                     power_get_battery_mv_reported());
    return bt_gatt_attr_read(conn, attr, buf, len, offset, &status, 1);
}

static ssize_t read_servo_pos(struct bt_conn *conn,
                              const struct bt_gatt_attr *attr,
                              void *buf, uint16_t len, uint16_t offset)
{
    return bt_gatt_attr_read(conn, attr, buf, len, offset,
                             &cached_servo_pos, sizeof(cached_servo_pos));
}

static ssize_t read_servo_hold(struct bt_conn *conn,
                               const struct bt_gatt_attr *attr,
                               void *buf, uint16_t len, uint16_t offset)
{
    return bt_gatt_attr_read(conn, attr, buf, len, offset,
                             &cached_servo_hold, sizeof(cached_servo_hold));
}

static ssize_t read_servo_open_us(struct bt_conn *conn,
                                  const struct bt_gatt_attr *attr,
                                  void *buf, uint16_t len, uint16_t offset)
{
    if (!check_auth(conn)) return BT_GATT_ERR(BT_ATT_ERR_AUTHENTICATION);
    struct fluxbot_config *cfg = main_get_config();
    return bt_gatt_attr_read(conn, attr, buf, len, offset,
                             &cfg->servo_open_us, sizeof(cfg->servo_open_us));
}

static ssize_t read_servo_closed_us(struct bt_conn *conn,
                                    const struct bt_gatt_attr *attr,
                                    void *buf, uint16_t len, uint16_t offset)
{
    if (!check_auth(conn)) return BT_GATT_ERR(BT_ATT_ERR_AUTHENTICATION);
    struct fluxbot_config *cfg = main_get_config();
    return bt_gatt_attr_read(conn, attr, buf, len, offset,
                             &cfg->servo_closed_us, sizeof(cfg->servo_closed_us));
}

static ssize_t read_servo_rest_us(struct bt_conn *conn,
                                  const struct bt_gatt_attr *attr,
                                  void *buf, uint16_t len, uint16_t offset)
{
    if (!check_auth(conn)) return BT_GATT_ERR(BT_ATT_ERR_AUTHENTICATION);
    struct fluxbot_config *cfg = main_get_config();
    return bt_gatt_attr_read(conn, attr, buf, len, offset,
                             &cfg->servo_rest_us, sizeof(cfg->servo_rest_us));
}

static ssize_t read_servo_rest_en(struct bt_conn *conn,
                                  const struct bt_gatt_attr *attr,
                                  void *buf, uint16_t len, uint16_t offset)
{
    if (!check_auth(conn)) return BT_GATT_ERR(BT_ATT_ERR_AUTHENTICATION);
    struct fluxbot_config *cfg = main_get_config();
    return bt_gatt_attr_read(conn, attr, buf, len, offset,
                             &cfg->servo_rest_enabled,
                             sizeof(cfg->servo_rest_enabled));
}

static ssize_t read_servo_move_dur(struct bt_conn *conn,
                                   const struct bt_gatt_attr *attr,
                                   void *buf, uint16_t len, uint16_t offset)
{
    if (!check_auth(conn)) return BT_GATT_ERR(BT_ATT_ERR_AUTHENTICATION);
    struct fluxbot_config *cfg = main_get_config();
    return bt_gatt_attr_read(conn, attr, buf, len, offset,
                             &cfg->servo_move_duration_ms,
                             sizeof(cfg->servo_move_duration_ms));
}

/* --- Start Mode (0x0022) — read/write, auth --- */
static ssize_t read_start_mode(struct bt_conn *conn,
                               const struct bt_gatt_attr *attr,
                               void *buf, uint16_t len, uint16_t offset)
{
    if (!check_auth(conn)) return BT_GATT_ERR(BT_ATT_ERR_AUTHENTICATION);
    uint8_t val = main_get_config()->start_mode;
    return bt_gatt_attr_read(conn, attr, buf, len, offset, &val, sizeof(val));
}

static ssize_t write_start_mode(struct bt_conn *conn,
                                const struct bt_gatt_attr *attr,
                                const void *buf, uint16_t len,
                                uint16_t offset, uint8_t flags)
{
    main_post_event(EVENT_BLE_ACTIVITY);
    if (!check_auth(conn)) return BT_GATT_ERR(BT_ATT_ERR_AUTHENTICATION);
    if (len != 1) return BT_GATT_ERR(BT_ATT_ERR_INVALID_ATTRIBUTE_LEN);

    uint8_t val = ((const uint8_t *)buf)[0];
    main_get_config()->start_mode = val;
    int rc = main_on_config_changed();
    if (rc == 0) {
        LOG_INF("Start mode set to %d via BLE", val);
    }
    return config_write_result(rc, len);
}

/* ============================================
 * GATT Write Callbacks
 * ============================================ */

static ssize_t write_device_id(struct bt_conn *conn,
                               const struct bt_gatt_attr *attr,
                               const void *buf, uint16_t len,
                               uint16_t offset, uint8_t flags)
{
    main_post_event(EVENT_BLE_ACTIVITY);
    if (!check_auth(conn)) return BT_GATT_ERR(BT_ATT_ERR_AUTHENTICATION);

    struct fluxbot_config *cfg = main_get_config();
    uint16_t copy_len = len < CONFIG_ID_MAX_LEN - 1 ? len : CONFIG_ID_MAX_LEN - 1;
    memcpy(cfg->device_id, buf, copy_len);
    cfg->device_id[copy_len] = '\0';

    LOG_INF("Device ID set to: %s", cfg->device_id);
    int rc = main_on_config_changed();
    if (rc == 0) {
        /* The advert name is rebuilt from the config at each advertising
         * start; the GAP Device Name is not, so set it here rather than
         * waiting for the next boot. */
        int nret = bt_set_name(cfg->device_id);
        if (nret) {
            LOG_WRN("bt_set_name after device ID write failed: %d", nret);
        }
    }
    return config_write_result(rc, len);
}

static ssize_t write_site_id(struct bt_conn *conn,
                             const struct bt_gatt_attr *attr,
                             const void *buf, uint16_t len,
                             uint16_t offset, uint8_t flags)
{
    main_post_event(EVENT_BLE_ACTIVITY);
    if (!check_auth(conn)) return BT_GATT_ERR(BT_ATT_ERR_AUTHENTICATION);

    struct fluxbot_config *cfg = main_get_config();
    uint16_t copy_len = len < CONFIG_ID_MAX_LEN - 1 ? len : CONFIG_ID_MAX_LEN - 1;
    memcpy(cfg->site_id, buf, copy_len);
    cfg->site_id[copy_len] = '\0';

    LOG_INF("Site ID set to: %s", cfg->site_id);
    return config_write_result(main_on_config_changed(), len);
}

static ssize_t write_last_collected(struct bt_conn *conn,
                                    const struct bt_gatt_attr *attr,
                                    const void *buf, uint16_t len,
                                    uint16_t offset, uint8_t flags)
{
    main_post_event(EVENT_BLE_ACTIVITY);
    if (!check_auth(conn)) return BT_GATT_ERR(BT_ATT_ERR_AUTHENTICATION);
    if (len != 4) return BT_GATT_ERR(BT_ATT_ERR_INVALID_ATTRIBUTE_LEN);

    uint32_t cycle_num;
    memcpy(&cycle_num, buf, 4);
    if (cycle_num > storage_get_cycle_count()) {
        return BT_GATT_ERR(BT_ATT_ERR_VALUE_NOT_ALLOWED);
    }
    int rc = storage_set_last_collected(cycle_num);
    if (rc == 0) {
        LOG_INF("Last collected set to: %d", cycle_num);
    }
    return config_write_result(rc, len);
}

static ssize_t write_cycle_request(struct bt_conn *conn,
                                   const struct bt_gatt_attr *attr,
                                   const void *buf, uint16_t len,
                                   uint16_t offset, uint8_t flags)
{
    main_post_event(EVENT_BLE_ACTIVITY);
    if (!check_auth(conn)) return BT_GATT_ERR(BT_ATT_ERR_AUTHENTICATION);
    if (len != 4 && len != 9) return BT_GATT_ERR(BT_ATT_ERR_INVALID_ATTRIBUTE_LEN);

    if (storage_card_swapped()) {
        LOG_WRN("Cycle transfer refused: card swapped, reload pending");
        return BT_GATT_ERR(ATT_ERR_CARD_SWAPPED);
    }

    int ret;

    if (len == 9) {
        /* {u8 index, u32 first, u32 last}: list entry index of 0x002C,
         * chunk header v2. last above the count is clamped to it (so
         * 0xFFFFFFFF reads to the end); a file whose count is not known
         * yet is clamped after the transfer's scan. */
        const uint8_t *b = buf;
        uint8_t index = b[0];
        uint32_t first = sys_get_le32(&b[1]);
        uint32_t last = sys_get_le32(&b[5]);
        struct storage_file_entry e;

        LOG_INF("Cycle transfer requested: file %u, %u to %u", index,
                (unsigned)first, (unsigned)last);
        ret = storage_get_file_entry(index, &e);
        if (ret == -ESTALE) {
            return BT_GATT_ERR(ATT_ERR_CARD_SWAPPED);
        }
        if (ret || !(e.valid_flags & STORAGE_FILE_DOWNLOADABLE) || first == 0 ||
            ((e.valid_flags & STORAGE_FILE_COUNT_KNOWN) && first > e.cycle_count)) {
            return BT_GATT_ERR(BT_ATT_ERR_VALUE_NOT_ALLOWED);
        }
        if ((e.valid_flags & STORAGE_FILE_COUNT_KNOWN) && last > e.cycle_count) {
            last = e.cycle_count;
        }
        ret = ble_transfer_start_file(conn, cycle_data_attr, index, first, last);
    } else {
        uint16_t start, end;
        memcpy(&start, buf, 2);
        memcpy(&end, (const uint8_t *)buf + 2, 2);

        LOG_INF("Cycle transfer requested: %d to %d", start, end);
        ret = ble_transfer_start(conn, cycle_data_attr, start, end);
    }
    if (ret == -EBUSY) {
        return BT_GATT_ERR(BT_ATT_ERR_PROCEDURE_IN_PROGRESS);
    }
    if (ret) {
        return BT_GATT_ERR(BT_ATT_ERR_UNLIKELY);
    }
    return len;
}

static ssize_t write_time_sync(struct bt_conn *conn,
                               const struct bt_gatt_attr *attr,
                               const void *buf, uint16_t len,
                               uint16_t offset, uint8_t flags)
{
    main_post_event(EVENT_BLE_ACTIVITY);
    if (!check_auth(conn)) return BT_GATT_ERR(BT_ATT_ERR_AUTHENTICATION);
    if (len != 4) return BT_GATT_ERR(BT_ATT_ERR_INVALID_ATTRIBUTE_LEN);

    uint32_t timestamp;
    memcpy(&timestamp, buf, 4);

    int ret = rtc_set_time((int64_t)timestamp);
    if (ret) {
        LOG_ERR("Time sync failed: %d", ret);
        return BT_GATT_ERR(BT_ATT_ERR_UNLIKELY);
    }

    LOG_INF("Time synced to: %u", timestamp);
    return len;
}

static ssize_t write_change_passkey(struct bt_conn *conn,
                                    const struct bt_gatt_attr *attr,
                                    const void *buf, uint16_t len,
                                    uint16_t offset, uint8_t flags)
{
    main_post_event(EVENT_BLE_ACTIVITY);
    if (!check_auth(conn)) return BT_GATT_ERR(BT_ATT_ERR_AUTHENTICATION);
    if (len != 12) return BT_GATT_ERR(BT_ATT_ERR_INVALID_ATTRIBUTE_LEN);

    const uint8_t *data = buf;
    char current[7] = {0};
    char new_pass[7] = {0};
    memcpy(current, &data[0], 6);
    memcpy(new_pass, &data[6], 6);

    /* Verify current passkey */
    struct fluxbot_config *cfg = main_get_config();
    if (strncmp(current, cfg->ble_passkey, 6) != 0) {
        LOG_WRN("Passkey change rejected: wrong current passkey");
        return BT_GATT_ERR(BT_ATT_ERR_AUTHENTICATION);
    }

    /* The BLE-stack passkey is numeric; atoi() on a non-digit string
     * would silently register a different number than the stored text —
     * a self-lockout on the next reconnect. */
    for (int i = 0; i < 6; i++) {
        if (new_pass[i] < '0' || new_pass[i] > '9') {
            LOG_WRN("Passkey change rejected: non-digit characters");
            return BT_GATT_ERR(BT_ATT_ERR_VALUE_NOT_ALLOWED);
        }
    }

    /* Update passkey */
    memcpy(cfg->ble_passkey, new_pass, 6);
    cfg->ble_passkey[6] = '\0';

    /* Convert to numeric for BLE stack */
    uint32_t new_numeric = (uint32_t)atoi(new_pass);
    ble_service_set_passkey(new_numeric);

    int rc = main_on_config_changed();
    if (rc == 0) {
        LOG_INF("Passkey changed");
    }
    return config_write_result(rc, len);
}

static ssize_t write_servo_pos(struct bt_conn *conn,
                               const struct bt_gatt_attr *attr,
                               const void *buf, uint16_t len,
                               uint16_t offset, uint8_t flags)
{
    main_post_event(EVENT_BLE_ACTIVITY);
    if (!check_auth(conn)) return BT_GATT_ERR(BT_ATT_ERR_AUTHENTICATION);
    if (len != 2) return BT_GATT_ERR(BT_ATT_ERR_INVALID_ATTRIBUTE_LEN);

    memcpy(&cached_servo_pos, buf, 2);
    servo_set_position(cached_servo_pos);
    return len;
}

static ssize_t write_servo_hold(struct bt_conn *conn,
                                const struct bt_gatt_attr *attr,
                                const void *buf, uint16_t len,
                                uint16_t offset, uint8_t flags)
{
    main_post_event(EVENT_BLE_ACTIVITY);
    if (!check_auth(conn)) return BT_GATT_ERR(BT_ATT_ERR_AUTHENTICATION);
    if (len != 1) return BT_GATT_ERR(BT_ATT_ERR_INVALID_ATTRIBUTE_LEN);

    cached_servo_hold = *(const uint8_t *)buf;

    /* Enable 5V rail for servo when holding, disable when releasing */
    if (cached_servo_hold) {
        power_5v_enable(true);
        k_sleep(K_MSEC(10));
    }
    servo_hold_enable(cached_servo_hold != 0);
    if (!cached_servo_hold) {
        power_5v_enable(false);
    }

    return len;
}

static ssize_t write_servo_save(struct bt_conn *conn,
                                const struct bt_gatt_attr *attr,
                                const void *buf, uint16_t len,
                                uint16_t offset, uint8_t flags,
                                const char *position_name,
                                uint16_t *config_field)
{
    if (!check_auth(conn)) return BT_GATT_ERR(BT_ATT_ERR_AUTHENTICATION);

    /* Save current servo position to config */
    *config_field = cached_servo_pos;
    LOG_INF("Servo %s saved: %d us", position_name, cached_servo_pos);
    return config_write_result(main_on_config_changed(), len);
}

static ssize_t write_sv_open(struct bt_conn *conn,
                             const struct bt_gatt_attr *attr,
                             const void *buf, uint16_t len,
                             uint16_t offset, uint8_t flags)
{
    main_post_event(EVENT_BLE_ACTIVITY);
    struct fluxbot_config *cfg = main_get_config();
    return write_servo_save(conn, attr, buf, len, offset, flags,
                            "open", &cfg->servo_open_us);
}

static ssize_t write_sv_close(struct bt_conn *conn,
                              const struct bt_gatt_attr *attr,
                              const void *buf, uint16_t len,
                              uint16_t offset, uint8_t flags)
{
    main_post_event(EVENT_BLE_ACTIVITY);
    struct fluxbot_config *cfg = main_get_config();
    return write_servo_save(conn, attr, buf, len, offset, flags,
                            "closed", &cfg->servo_closed_us);
}

static ssize_t write_sv_rest(struct bt_conn *conn,
                             const struct bt_gatt_attr *attr,
                             const void *buf, uint16_t len,
                             uint16_t offset, uint8_t flags)
{
    main_post_event(EVENT_BLE_ACTIVITY);
    struct fluxbot_config *cfg = main_get_config();
    return write_servo_save(conn, attr, buf, len, offset, flags,
                            "rest", &cfg->servo_rest_us);
}

static ssize_t write_servo_rest_en(struct bt_conn *conn,
                                   const struct bt_gatt_attr *attr,
                                   const void *buf, uint16_t len,
                                   uint16_t offset, uint8_t flags)
{
    main_post_event(EVENT_BLE_ACTIVITY);
    if (!check_auth(conn)) return BT_GATT_ERR(BT_ATT_ERR_AUTHENTICATION);
    if (len != 1) return BT_GATT_ERR(BT_ATT_ERR_INVALID_ATTRIBUTE_LEN);

    struct fluxbot_config *cfg = main_get_config();
    uint8_t val = *(const uint8_t *)buf;
    cfg->servo_rest_enabled = val ? 1 : 0;
    LOG_INF("Servo rest enabled set: %d", cfg->servo_rest_enabled);
    servo_load_config(cfg);
    return config_write_result(main_on_config_changed(), len);
}

static ssize_t write_servo_move_dur(struct bt_conn *conn,
                                    const struct bt_gatt_attr *attr,
                                    const void *buf, uint16_t len,
                                    uint16_t offset, uint8_t flags)
{
    main_post_event(EVENT_BLE_ACTIVITY);
    if (!check_auth(conn)) return BT_GATT_ERR(BT_ATT_ERR_AUTHENTICATION);
    if (len != 2) return BT_GATT_ERR(BT_ATT_ERR_INVALID_ATTRIBUTE_LEN);

    struct fluxbot_config *cfg = main_get_config();
    uint16_t val;
    memcpy(&val, buf, sizeof(uint16_t));
    if (val > CONFIG_MAX_SERVO_MOVE_DURATION_MS) {
        val = CONFIG_MAX_SERVO_MOVE_DURATION_MS;
    }
    /* 0 = instant move; nonzero slews must cover the worst-case travel
     * time or the base settle cuts PWM early (see config.h). */
    if (val != 0 && val < CONFIG_MIN_SERVO_MOVE_DURATION_MS) {
        val = CONFIG_MIN_SERVO_MOVE_DURATION_MS;
    }
    cfg->servo_move_duration_ms = val;
    LOG_INF("Servo move duration set: %d ms", val);
    servo_load_config(cfg);
    return config_write_result(main_on_config_changed(), len);
}

static ssize_t write_test_cycle(struct bt_conn *conn,
                                const struct bt_gatt_attr *attr,
                                const void *buf, uint16_t len,
                                uint16_t offset, uint8_t flags)
{
    if (!check_auth(conn)) {
        return BT_GATT_ERR(BT_ATT_ERR_AUTHENTICATION);
    }

    if (test_cycle_active || co2_cal_in_progress() || power_off_requested()) {
        return BT_GATT_ERR(BT_ATT_ERR_PROCEDURE_IN_PROGRESS);
    }

    test_cycle_active = true;
    main_post_event(EVENT_TEST_CYCLE);
    LOG_INF("Test cycle triggered via BLE");

    return len;
}

/* ============================================
 * Scheduling Config Read/Write Callbacks
 * ============================================ */

static ssize_t read_wake_interval(struct bt_conn *conn,
    const struct bt_gatt_attr *attr, void *buf,
    uint16_t len, uint16_t offset)
{
    struct fluxbot_config *cfg = main_get_config();
    return bt_gatt_attr_read(conn, attr, buf, len, offset,
                             &cfg->wake_interval_min, sizeof(uint16_t));
}

static ssize_t write_wake_interval(struct bt_conn *conn,
    const struct bt_gatt_attr *attr, const void *buf,
    uint16_t len, uint16_t offset, uint8_t flags)
{
    main_post_event(EVENT_BLE_ACTIVITY);
    if (len != sizeof(uint16_t)) {
        return BT_GATT_ERR(BT_ATT_ERR_INVALID_ATTRIBUTE_LEN);
    }
    struct fluxbot_config *cfg = main_get_config();
    memcpy(&cfg->wake_interval_min, buf, sizeof(uint16_t));
    LOG_INF("wake_interval_min set to %d", cfg->wake_interval_min);
    return config_write_result(main_on_config_changed(), len);
}

static ssize_t read_cycle_offset(struct bt_conn *conn,
    const struct bt_gatt_attr *attr, void *buf,
    uint16_t len, uint16_t offset)
{
    struct fluxbot_config *cfg = main_get_config();
    return bt_gatt_attr_read(conn, attr, buf, len, offset,
                             &cfg->cycle_offset_min, sizeof(uint16_t));
}

static ssize_t write_cycle_offset(struct bt_conn *conn,
    const struct bt_gatt_attr *attr, const void *buf,
    uint16_t len, uint16_t offset, uint8_t flags)
{
    main_post_event(EVENT_BLE_ACTIVITY);
    if (len != sizeof(uint16_t)) {
        return BT_GATT_ERR(BT_ATT_ERR_INVALID_ATTRIBUTE_LEN);
    }
    struct fluxbot_config *cfg = main_get_config();
    memcpy(&cfg->cycle_offset_min, buf, sizeof(uint16_t));
    LOG_INF("cycle_offset_min set to %d", cfg->cycle_offset_min);
    return config_write_result(main_on_config_changed(), len);
}

static ssize_t read_baseline_duration(struct bt_conn *conn,
    const struct bt_gatt_attr *attr, void *buf,
    uint16_t len, uint16_t offset)
{
    struct fluxbot_config *cfg = main_get_config();
    return bt_gatt_attr_read(conn, attr, buf, len, offset,
                             &cfg->baseline_duration_min, sizeof(uint16_t));
}

static ssize_t write_baseline_duration(struct bt_conn *conn,
    const struct bt_gatt_attr *attr, const void *buf,
    uint16_t len, uint16_t offset, uint8_t flags)
{
    main_post_event(EVENT_BLE_ACTIVITY);
    if (len != sizeof(uint16_t)) {
        return BT_GATT_ERR(BT_ATT_ERR_INVALID_ATTRIBUTE_LEN);
    }
    struct fluxbot_config *cfg = main_get_config();
    memcpy(&cfg->baseline_duration_min, buf, sizeof(uint16_t));
    LOG_INF("baseline_duration_min set to %d", cfg->baseline_duration_min);
    return config_write_result(main_on_config_changed(), len);
}

static ssize_t read_baseline_interval(struct bt_conn *conn,
    const struct bt_gatt_attr *attr, void *buf,
    uint16_t len, uint16_t offset)
{
    struct fluxbot_config *cfg = main_get_config();
    return bt_gatt_attr_read(conn, attr, buf, len, offset,
                             &cfg->baseline_interval_sec, sizeof(uint16_t));
}

static ssize_t write_baseline_interval(struct bt_conn *conn,
    const struct bt_gatt_attr *attr, const void *buf,
    uint16_t len, uint16_t offset, uint8_t flags)
{
    main_post_event(EVENT_BLE_ACTIVITY);
    if (len != sizeof(uint16_t)) {
        return BT_GATT_ERR(BT_ATT_ERR_INVALID_ATTRIBUTE_LEN);
    }
    struct fluxbot_config *cfg = main_get_config();
    memcpy(&cfg->baseline_interval_sec, buf, sizeof(uint16_t));
    LOG_INF("baseline_interval_sec set to %d", cfg->baseline_interval_sec);
    return config_write_result(main_on_config_changed(), len);
}

static ssize_t read_idle_timeout(struct bt_conn *conn,
    const struct bt_gatt_attr *attr, void *buf,
    uint16_t len, uint16_t offset)
{
    struct fluxbot_config *cfg = main_get_config();
    return bt_gatt_attr_read(conn, attr, buf, len, offset,
                             &cfg->idle_timeout_sec, sizeof(uint16_t));
}

static ssize_t write_idle_timeout(struct bt_conn *conn,
    const struct bt_gatt_attr *attr, const void *buf,
    uint16_t len, uint16_t offset, uint8_t flags)
{
    main_post_event(EVENT_BLE_ACTIVITY);
    if (len != sizeof(uint16_t)) {
        return BT_GATT_ERR(BT_ATT_ERR_INVALID_ATTRIBUTE_LEN);
    }
    struct fluxbot_config *cfg = main_get_config();
    memcpy(&cfg->idle_timeout_sec, buf, sizeof(uint16_t));
    LOG_INF("idle_timeout_sec set to %d", cfg->idle_timeout_sec);
    return config_write_result(main_on_config_changed(), len);
}

/* Alarm (0x0029): sticky data-loss alarm (alarm.c). Read 9 bytes LE:
 * u8 flags, u32 lost_cycles, u32 first_ts. Write 1 byte ALARM_ACK_CODE to
 * clear it; anything else is ATT 0x13. */
#define ALARM_ACK_CODE 0xA5

static ssize_t read_alarm(struct bt_conn *conn,
    const struct bt_gatt_attr *attr, void *buf,
    uint16_t len, uint16_t offset)
{
    uint8_t val[9];
    uint32_t lost = alarm_lost_cycles();
    uint32_t first = alarm_first_ts();

    val[0] = alarm_flags();
    memcpy(&val[1], &lost, sizeof(lost));
    memcpy(&val[5], &first, sizeof(first));
    return bt_gatt_attr_read(conn, attr, buf, len, offset, val, sizeof(val));
}

/* Last calibration (0x002B): the latest struct cal_record (cal_log.h),
 * CAL_RECORD_SIZE bytes LE; version byte 0 = none recorded. Served from RAM
 * (loaded from the settings store at boot), never from the SD card. */
static ssize_t read_last_cal(struct bt_conn *conn,
    const struct bt_gatt_attr *attr, void *buf,
    uint16_t len, uint16_t offset)
{
    struct cal_record rec;

    cal_log_get(&rec);
    return bt_gatt_attr_read(conn, attr, buf, len, offset, &rec, sizeof(rec));
}

/* Unit and data-file identity (0x002A): 25 bytes LE from the storage
 * thread's RAM cache, never from the SD card. u8 file_version, u8
 * valid_flags, writer_addr[6], u32 created_timestamp, u32 device_id_hash,
 * u32 settings_hash, u32 settings_since, u8 geometry_source; a field whose
 * valid_flags bit is clear is zero. Bit 5 (geometry_source) is always set.
 * ATT 0x81 while a card swap is pending, so the app never keys a download
 * on the old card. */
#define IDENTITY_LEN 25

static ssize_t read_identity(struct bt_conn *conn,
    const struct bt_gatt_attr *attr, void *buf,
    uint16_t len, uint16_t offset)
{
    struct storage_identity id;
    uint8_t val[IDENTITY_LEN] = { 0 };

    if (storage_get_identity(&id) == -ESTALE) {
        return BT_GATT_ERR(ATT_ERR_CARD_SWAPPED);
    }
    val[0] = id.file_version;
    val[1] = id.valid_flags;
    memcpy(&val[2], id.writer_addr, sizeof(id.writer_addr));
    sys_put_le32(id.created_timestamp, &val[8]);
    sys_put_le32(id.device_id_hash, &val[12]);

    uint32_t s_hash, s_since;
    uint8_t s_flags;

    if (alarm_smark_get(&s_hash, &s_since, &s_flags)) {
        val[1] |= STORAGE_IDENT_SETTINGS;
        sys_put_le32(s_hash, &val[16]);
        if (s_flags & SMARK_SINCE_VALID) {
            val[1] |= STORAGE_IDENT_SINCE;
            if (s_flags & SMARK_SINCE_RTC) {
                val[1] |= STORAGE_IDENT_SINCE_RTC;
            }
            sys_put_le32(s_since, &val[20]);
        }
    }
    struct chamber_geometry geo;

    config_effective_geometry(main_get_config(), &geo);
    val[1] |= STORAGE_IDENT_GEOMETRY;
    val[24] = geo.source;
    return bt_gatt_attr_read(conn, attr, buf, len, offset, val, sizeof(val));
}

/* Data files (0x002C): u8 count, u8 list_flags, then count entries of 24
 * bytes LE (u8 index, u8 kind, u16 number, u8 file_version, u8
 * valid_flags, writer_addr[6], u32 created_timestamp, u32 cycle_count, u32
 * file_size) from the storage thread's RAM list, never from the card. A
 * field whose valid_flags bit is clear is zero. Long read: up to 386 bytes,
 * so the value lives in a static buffer (GATT reads run one at a time on the
 * BT RX thread) and is rebuilt at offset 0 only, so the read blobs of one
 * long read agree. ATT 0x81 while a card swap is pending. */
#define DATA_FILE_ENTRY_LEN 24
#define DATA_FILES_MAX_LEN  (2 + DATA_FILE_ENTRY_LEN * STORAGE_FILE_LIST_MAX)

static uint8_t data_files_val[DATA_FILES_MAX_LEN];
static uint16_t data_files_len;
static struct storage_file_entry data_files_list[STORAGE_FILE_LIST_MAX];

static ssize_t read_data_files(struct bt_conn *conn,
    const struct bt_gatt_attr *attr, void *buf,
    uint16_t len, uint16_t offset)
{
    if (offset == 0) {
        struct storage_file_entry *list = data_files_list;
        uint8_t count, flags;

        if (storage_get_file_list(list, &count, &flags) == -ESTALE) {
            return BT_GATT_ERR(ATT_ERR_CARD_SWAPPED);
        }
        memset(data_files_val, 0, sizeof(data_files_val));
        data_files_val[0] = count;
        data_files_val[1] = flags;
        for (uint8_t i = 0; i < count; i++) {
            uint8_t *p = &data_files_val[2 + DATA_FILE_ENTRY_LEN * i];
            const struct storage_file_entry *e = &list[i];

            p[0] = i;
            p[1] = e->kind;
            sys_put_le16(e->number, &p[2]);
            p[4] = e->file_version;
            p[5] = e->valid_flags;
            if (e->valid_flags & STORAGE_FILE_IDENTITY) {
                memcpy(&p[6], e->writer_addr, sizeof(e->writer_addr));
                sys_put_le32(e->created_timestamp, &p[12]);
            }
            if (e->valid_flags & STORAGE_FILE_COUNT_KNOWN) {
                sys_put_le32(e->cycle_count, &p[16]);
            }
            sys_put_le32(e->file_size, &p[20]);
        }
        data_files_len = 2 + DATA_FILE_ENTRY_LEN * count;
    }
    return bt_gatt_attr_read(conn, attr, buf, len, offset, data_files_val,
                             data_files_len);
}

static ssize_t write_alarm(struct bt_conn *conn,
    const struct bt_gatt_attr *attr, const void *buf,
    uint16_t len, uint16_t offset, uint8_t flags)
{
    main_post_event(EVENT_BLE_ACTIVITY);
    if (len != 1) {
        return BT_GATT_ERR(BT_ATT_ERR_INVALID_ATTRIBUTE_LEN);
    }
    if (((const uint8_t *)buf)[0] != ALARM_ACK_CODE) {
        return BT_GATT_ERR(BT_ATT_ERR_VALUE_NOT_ALLOWED);
    }
    alarm_ack();
    return len;
}

/* Power Off (0x002D): write 1 byte POWER_OFF_CODE. The handler only checks
 * and posts; main notifies Disconnect Reason 0x05, disconnects, cleans up
 * BLE mode and runs shutdown() (lid closed, System OFF, reed wakes). Refused
 * with ATT 0xFE while a test cycle or CO2 calibration runs; a download does
 * not block it (the disconnect aborts the transfer). A repeat write while
 * pending succeeds and changes nothing. */
static ssize_t write_power_off(struct bt_conn *conn,
    const struct bt_gatt_attr *attr, const void *buf,
    uint16_t len, uint16_t offset, uint8_t flags)
{
    main_post_event(EVENT_BLE_ACTIVITY);
    if (!check_auth(conn)) {
        return BT_GATT_ERR(BT_ATT_ERR_AUTHENTICATION);
    }
    if (len != 1) {
        return BT_GATT_ERR(BT_ATT_ERR_INVALID_ATTRIBUTE_LEN);
    }
    if (((const uint8_t *)buf)[0] != POWER_OFF_CODE) {
        return BT_GATT_ERR(BT_ATT_ERR_VALUE_NOT_ALLOWED);
    }
    if (power_off_requested()) {
        return len;
    }
    if (test_cycle_active || co2_cal_in_progress()) {
        LOG_WRN("Power off: refused, a test cycle or calibration is running");
        return BT_GATT_ERR(BT_ATT_ERR_PROCEDURE_IN_PROGRESS);
    }
    atomic_set(&power_off_pending, 1);
    main_post_event(EVENT_POWER_OFF);
    LOG_WRN("Power off requested via BLE");
    return len;
}

/* New Data File (0x002E): write 1 byte NEW_DATA_FILE_CODE. Archives the data
 * file as ARCHnnnn.DAT and starts a new one, then answers, as a config write
 * answers after its card save. A scheduled cycle interrupted by this
 * connection is saved to the old file first, as incomplete, once the checks
 * which need no card have passed. Blocks the BT RX thread for at most 13 s
 * (1 s for main to end the cycle, 12 s in storage_new_data_file), which also
 * keeps every other write (a download, a test cycle) out until it is done. */
#define NEW_DATA_FILE_CODE 0xDF
#define CYCLE_END_WAIT_MS  1000

static ssize_t write_new_data_file(struct bt_conn *conn,
    const struct bt_gatt_attr *attr, const void *buf,
    uint16_t len, uint16_t offset, uint8_t flags)
{
    main_post_event(EVENT_BLE_ACTIVITY);
    if (!check_auth(conn)) {
        return BT_GATT_ERR(BT_ATT_ERR_AUTHENTICATION);
    }
    if (len != 1) {
        return BT_GATT_ERR(BT_ATT_ERR_INVALID_ATTRIBUTE_LEN);
    }
    if (((const uint8_t *)buf)[0] != NEW_DATA_FILE_CODE) {
        return BT_GATT_ERR(BT_ATT_ERR_VALUE_NOT_ALLOWED);
    }
    if (test_cycle_active || co2_cal_in_progress() || power_off_requested() ||
        ble_transfer_busy()) {
        LOG_WRN("New data file: refused, another operation is running");
        return BT_GATT_ERR(BT_ATT_ERR_PROCEDURE_IN_PROGRESS);
    }
    if (!main_config_loaded()) {
        LOG_WRN("New data file: refused, config never loaded from SD");
        return BT_GATT_ERR(BT_ATT_ERR_WRITE_NOT_PERMITTED);
    }
    if (storage_card_swapped()) {
        LOG_WRN("New data file: refused, card swapped, reload pending");
        return BT_GATT_ERR(ATT_ERR_CARD_SWAPPED);
    }
    if (!storage_index_built()) {
        LOG_WRN("New data file: refused, the cycle index is not built");
        return BT_GATT_ERR(BT_ATT_ERR_UNLIKELY);
    }
    /* The storage thread checks this again; here it spares the interrupted
     * cycle, which ends up in the old file and so makes an archive certain. */
    if (main_cycle_interrupted() && storage_file_list_full()) {
        LOG_WRN("New data file: refused, the data file list is full");
        return BT_GATT_ERR(BT_ATT_ERR_INSUFFICIENT_RESOURCES);
    }

    LOG_WRN("New data file requested via BLE");
    int ret = main_end_interrupted_cycle(CYCLE_END_WAIT_MS);

    if (ret == 0) {
        ret = storage_new_data_file(main_get_config());
    }

    main_post_event(EVENT_BLE_ACTIVITY);
    switch (ret) {
    case 0:
        return len;
    case -EBUSY:
        return BT_GATT_ERR(BT_ATT_ERR_PROCEDURE_IN_PROGRESS);
    case -ESTALE:
        return BT_GATT_ERR(ATT_ERR_CARD_SWAPPED);
    case -EMLINK:
        return BT_GATT_ERR(BT_ATT_ERR_INSUFFICIENT_RESOURCES);
    default:
        LOG_ERR("New data file: failed (%d)", ret);
        return BT_GATT_ERR(BT_ATT_ERR_UNLIKELY);
    }
}

static ssize_t read_burst_duration(struct bt_conn *conn,
    const struct bt_gatt_attr *attr, void *buf,
    uint16_t len, uint16_t offset)
{
    struct fluxbot_config *cfg = main_get_config();
    return bt_gatt_attr_read(conn, attr, buf, len, offset,
                             &cfg->burst_duration_min, sizeof(uint16_t));
}

static ssize_t write_burst_duration(struct bt_conn *conn,
    const struct bt_gatt_attr *attr, const void *buf,
    uint16_t len, uint16_t offset, uint8_t flags)
{
    main_post_event(EVENT_BLE_ACTIVITY);
    if (len != sizeof(uint16_t)) {
        return BT_GATT_ERR(BT_ATT_ERR_INVALID_ATTRIBUTE_LEN);
    }
    struct fluxbot_config *cfg = main_get_config();
    memcpy(&cfg->burst_duration_min, buf, sizeof(uint16_t));
    LOG_INF("burst_duration_min set to %d", cfg->burst_duration_min);
    return config_write_result(main_on_config_changed(), len);
}

static ssize_t read_burst_interval(struct bt_conn *conn,
    const struct bt_gatt_attr *attr, void *buf,
    uint16_t len, uint16_t offset)
{
    struct fluxbot_config *cfg = main_get_config();
    return bt_gatt_attr_read(conn, attr, buf, len, offset,
                             &cfg->burst_interval_sec, sizeof(uint16_t));
}

static ssize_t write_burst_interval(struct bt_conn *conn,
    const struct bt_gatt_attr *attr, const void *buf,
    uint16_t len, uint16_t offset, uint8_t flags)
{
    main_post_event(EVENT_BLE_ACTIVITY);
    if (len != sizeof(uint16_t)) {
        return BT_GATT_ERR(BT_ATT_ERR_INVALID_ATTRIBUTE_LEN);
    }
    struct fluxbot_config *cfg = main_get_config();
    memcpy(&cfg->burst_interval_sec, buf, sizeof(uint16_t));
    LOG_INF("burst_interval_sec set to %d", cfg->burst_interval_sec);
    return config_write_result(main_on_config_changed(), len);
}

/* ============================================
 * CCC (Client Characteristic Configuration) for notifications
 * ============================================ */
static void cycle_data_ccc_changed(const struct bt_gatt_attr *attr, uint16_t value)
{
    LOG_INF("Cycle data notifications %s",
            (value == BT_GATT_CCC_NOTIFY) ? "enabled" : "disabled");
    /* Store the characteristic value attr for notify calls.
     * Layout: [N] char decl, [N+1] char value, [N+2] CUD, [N+3] CCC.
     * attr points to CCC (N+3), so value attr is attr - 2. */
    if (value == BT_GATT_CCC_NOTIFY) {
        cycle_data_attr = attr - 2;
    }
}

static void live_sample_ccc_changed(const struct bt_gatt_attr *attr, uint16_t value)
{
    live_sample_subscribed = (value == BT_GATT_CCC_NOTIFY);
    if (live_sample_subscribed) {
        live_sample_attr = attr - 1;
    }
    LOG_INF("Live sample notifications %s",
            live_sample_subscribed ? "enabled" : "disabled");
}

/* Forward declarations for live readings stream timer helpers
 * (defined below; referenced from live_stream_ccc_changed). */
static void ble_service_start_live_stream_timer(uint16_t interval_sec);
static void ble_service_stop_live_stream_timer(void);

/* Live Readings Stream (0x0027) — periodic notify of the 13-byte live reading
 * payload. Cadence comes from config->live_readings_interval_sec. Fires only
 * while CCC subscribed and no test cycle is active. */
int ble_service_push_live_stream(void)
{
    if (!live_stream_subscribed || !live_stream_attr) {
        return 0;
    }
    if (test_cycle_active || co2_cal_in_progress()) {
        return 0;
    }
    /* Snapshot current_conn under irq_lock and take a ref so the connection
     * can't be freed between here and bt_gatt_notify() below (the payload
     * assembly does slow sensor work in between). */
    struct bt_conn *conn = NULL;
    unsigned int key = irq_lock();
    if (current_conn) {
        conn = bt_conn_ref(current_conn);
    }
    irq_unlock(key);
    if (!conn) {
        return 0;
    }
    uint8_t payload[13];
    struct live_values v;
    assemble_live_payload(payload, &v);
    int err = bt_gatt_notify(conn, live_stream_attr, payload, sizeof(payload));
    if (err == 0) {
        /* The live stream's purpose is to keep the session alive while the
         * user sits on device-scoped screens. Count each successful notify
         * as BLE activity so the 5-min idle timeout doesn't fire. */
        main_post_event(EVENT_BLE_ACTIVITY);
        LOG_INF("Live: CO2=%u ppm, T=%d.%02u C, RH=%u.%02u%%, P=%u.%u hPa",
                v.co2,
                v.temp / 100, (unsigned)((v.temp < 0 ? -v.temp : v.temp) % 100),
                v.humidity / 100, v.humidity % 100,
                v.pressure / 10, v.pressure % 10);
    } else if (err != -ENOMEM) {
        LOG_WRN("Live readings stream notify failed: %d", err);
    }
    bt_conn_unref(conn);
    return err;
}

static void live_stream_push_handler(struct k_work *work)
{
    ARG_UNUSED(work);
    ble_service_push_live_stream();
}

static void live_stream_timer_expiry(struct k_timer *timer)
{
    ARG_UNUSED(timer);
    /* Submit to dedicated workqueue — must NOT use system workqueue
     * (SoftDevice Controller TX completion runs there). */
    k_work_submit_to_queue(&live_stream_workq, &live_stream_push_work);
}

static void ble_service_start_live_stream_timer(uint16_t interval_sec)
{
    k_timer_stop(&live_stream_timer);
    k_timer_start(&live_stream_timer,
                  K_SECONDS(interval_sec),
                  K_SECONDS(interval_sec));
}

static void ble_service_stop_live_stream_timer(void)
{
    k_timer_stop(&live_stream_timer);
}

static void live_stream_ccc_changed(const struct bt_gatt_attr *attr, uint16_t value)
{
    live_stream_subscribed = (value == BT_GATT_CCC_NOTIFY);
    if (live_stream_subscribed) {
        /* CCC sits immediately after the value attr (no CUD between) — attr - 1. */
        live_stream_attr = attr - 1;
        ble_service_start_live_stream_timer(
            main_get_config()->live_readings_interval_sec);
    } else {
        ble_service_stop_live_stream_timer();
    }
    LOG_INF("Live readings stream %s",
            live_stream_subscribed ? "enabled" : "disabled");
}

static ssize_t read_lid_state(struct bt_conn *conn,
                              const struct bt_gatt_attr *attr,
                              void *buf, uint16_t len, uint16_t offset)
{
    uint8_t val = power_hall_sensor_closed() ? 0x01 : 0x00;
    return bt_gatt_attr_read(conn, attr, buf, len, offset, &val, sizeof(val));
}

static void lid_state_notify_if_changed(void)
{
    if (!lid_state_subscribed || !lid_state_attr) {
        return;
    }

    uint8_t val = power_hall_sensor_closed() ? 0x01 : 0x00;
    if (val == lid_state_last_notified) {
        return;
    }

    /* Snapshot current_conn under irq_lock and take a ref so it can't be
     * freed between the check and bt_gatt_notify(). */
    struct bt_conn *conn = NULL;
    unsigned int key = irq_lock();
    if (current_conn) {
        conn = bt_conn_ref(current_conn);
    }
    irq_unlock(key);
    if (!conn) {
        return;
    }

    int err = bt_gatt_notify(conn, lid_state_attr, &val, sizeof(val));
    if (err == 0) {
        lid_state_last_notified = val;
    } else if (err != -ENOMEM) {
        /* ENOMEM = TX buffer full; will retry next tick. Other errors are worth a log. */
        LOG_WRN("Lid state notify failed: %d", err);
    }
    bt_conn_unref(conn);
}

static void lid_state_poll_work_handler(struct k_work *work)
{
    ARG_UNUSED(work);
    lid_state_notify_if_changed();
    if (lid_state_subscribed) {
        k_work_schedule(&lid_state_poll_work, K_MSEC(LID_STATE_POLL_INTERVAL_MS));
    }
}

static void disconnect_reason_ccc_changed(const struct bt_gatt_attr *attr, uint16_t value)
{
    disconnect_reason_subscribed = (value == BT_GATT_CCC_NOTIFY);
    if (disconnect_reason_subscribed) {
        disconnect_reason_attr = attr - 1;
    }
    LOG_INF("Disconnect reason notifications %s",
            disconnect_reason_subscribed ? "enabled" : "disabled");
}

static void lid_state_ccc_changed(const struct bt_gatt_attr *attr, uint16_t value)
{
    lid_state_subscribed = (value == BT_GATT_CCC_NOTIFY);
    if (lid_state_subscribed) {
        /* CCC sits immediately after the value attr (no CUD between) — attr - 1.
         * Matches Disconnect Reason / Live Sample precedent. */
        lid_state_attr = attr - 1;
        lid_state_last_notified = 0xFF;  /* force immediate notify of current state */
        k_work_schedule(&lid_state_poll_work, K_NO_WAIT);
    } else {
        k_work_cancel_delayable(&lid_state_poll_work);
    }
    LOG_INF("Lid state notifications %s",
            lid_state_subscribed ? "enabled" : "disabled");
}

/* ============================================
 * App-facing characteristics
 * ============================================ */

/* --- Chamber Volume (0x001A) / Area (0x001B) — read/write, auth ---
 * Read: the effective value (the unit's own, else the config.txt default,
 * else the compiled default; 0x002A byte 24 says which). Write: u16 LE into
 * the unit's own geometry in flash (NVS flux/unit), never config.txt. A
 * value outside the config range is refused with ATT 0x13, not clamped;
 * 0x0E if the flash write fails. Not refused during a card swap or on
 * defaults, since nothing goes to the card. */
static ssize_t read_chamber_volume(struct bt_conn *conn,
                                   const struct bt_gatt_attr *attr,
                                   void *buf, uint16_t len, uint16_t offset)
{
	struct chamber_geometry geo;

	config_effective_geometry(main_get_config(), &geo);
	return bt_gatt_attr_read(conn, attr, buf, len, offset,
				 &geo.volume_ml, sizeof(geo.volume_ml));
}

static ssize_t read_chamber_area(struct bt_conn *conn,
                                 const struct bt_gatt_attr *attr,
                                 void *buf, uint16_t len, uint16_t offset)
{
	struct chamber_geometry geo;

	config_effective_geometry(main_get_config(), &geo);
	return bt_gatt_attr_read(conn, attr, buf, len, offset,
				 &geo.area_cm2, sizeof(geo.area_cm2));
}

static ssize_t write_chamber_field(struct bt_conn *conn, const void *buf,
				   uint16_t len, uint16_t offset, uint8_t field)
{
	main_post_event(EVENT_BLE_ACTIVITY);
	if (!check_auth(conn)) return BT_GATT_ERR(BT_ATT_ERR_AUTHENTICATION);
	if (offset != 0) return BT_GATT_ERR(BT_ATT_ERR_INVALID_OFFSET);
	if (len != 2) return BT_GATT_ERR(BT_ATT_ERR_INVALID_ATTRIBUTE_LEN);

	int rc = main_set_unit_geometry(field, sys_get_le16(buf));

	if (rc == -EIO) {
		return BT_GATT_ERR(BT_ATT_ERR_UNLIKELY);
	}
	if (rc) {
		return BT_GATT_ERR(BT_ATT_ERR_VALUE_NOT_ALLOWED);
	}
	return len;
}

static ssize_t write_chamber_volume(struct bt_conn *conn,
                                    const struct bt_gatt_attr *attr,
                                    const void *buf, uint16_t len,
                                    uint16_t offset, uint8_t flags)
{
	return write_chamber_field(conn, buf, len, offset, UNIT_GEOM_VOLUME);
}

static ssize_t write_chamber_area(struct bt_conn *conn,
                                  const struct bt_gatt_attr *attr,
                                  const void *buf, uint16_t len,
                                  uint16_t offset, uint8_t flags)
{
	return write_chamber_field(conn, buf, len, offset, UNIT_GEOM_AREA);
}

/* --- CO2 Calibrate (0x001C) — read/write, auth ---
 * Write 1 byte: 0x01 background cal, 0x02 restore factory cal. The handler
 * only validates and queues. The sequence blocks for up to ~45 s, so it runs
 * on the main thread (EVENT_CO2_CAL, the same path as the test cycle), which
 * is the single sensor owner. Read returns the CO2_CAL_STATUS_* byte, which
 * the app polls after the write. */
static ssize_t write_co2_calibrate(struct bt_conn *conn,
                                   const struct bt_gatt_attr *attr,
                                   const void *buf, uint16_t len,
                                   uint16_t offset, uint8_t flags)
{
	main_post_event(EVENT_BLE_ACTIVITY);
	if (!check_auth(conn)) {
		return BT_GATT_ERR(BT_ATT_ERR_AUTHENTICATION);
	}
	if (len != 1) {
		return BT_GATT_ERR(BT_ATT_ERR_INVALID_ATTRIBUTE_LEN);
	}

	uint8_t cmd = ((const uint8_t *)buf)[0];
	enum co2_cal_kind kind;

	if (cmd == CO2_CAL_CMD_BACKGROUND) {
		kind = CO2_CAL_BACKGROUND;
	} else if (cmd == CO2_CAL_CMD_FACTORY_RESTORE) {
		kind = CO2_CAL_FACTORY_RESTORE;
	} else {
		LOG_WRN("CO2 cal: unknown command 0x%02x rejected", cmd);
		return BT_GATT_ERR(BT_ATT_ERR_VALUE_NOT_ALLOWED);
	}

	if (test_cycle_active || co2_cal_in_progress() || power_off_requested()) {
		LOG_WRN("CO2 cal: refused, a test cycle, calibration or power off is pending");
		return BT_GATT_ERR(BT_ATT_ERR_PROCEDURE_IN_PROGRESS);
	}

	/* A background calibration anchors whatever the sensor sees to fresh
	 * air (~400 ppm). With the lid closed (e.g. a reed swipe during the
	 * burst entered BLE mode sealed) that is chamber air, so refuse it.
	 * Factory restore does not depend on the air and stays allowed. */
	if (kind == CO2_CAL_BACKGROUND && power_hall_sensor_closed()) {
		LOG_WRN("CO2 cal: background calibration refused, lid reads closed");
		return BT_GATT_ERR(BT_ATT_ERR_VALUE_NOT_ALLOWED);
	}

	co2_cal_pending_kind = kind;
	atomic_set(&co2_cal_status, CO2_CAL_STATUS_IN_PROGRESS);
	main_post_event(EVENT_CO2_CAL);
	LOG_INF("CO2 cal: %s requested via BLE", co2_sensor_cal_kind_name(kind));
	return len;
}

static ssize_t read_co2_cal_status(struct bt_conn *conn,
                                   const struct bt_gatt_attr *attr,
                                   void *buf, uint16_t len, uint16_t offset)
{
	if (!check_auth(conn)) {
		return BT_GATT_ERR(BT_ATT_ERR_AUTHENTICATION);
	}
	/* The app polls this while the calibration runs and the live stream is
	 * paused; count the polls as activity so the idle timeout stays away. */
	main_post_event(EVENT_BLE_ACTIVITY);
	uint8_t status = (uint8_t)atomic_get(&co2_cal_status);
	return bt_gatt_attr_read(conn, attr, buf, len, offset, &status, sizeof(status));
}

/* --- Last Cycle Status (0x001D) — read-only, open --- */
static ssize_t read_last_cycle_status(struct bt_conn *conn,
                                      const struct bt_gatt_attr *attr,
                                      void *buf, uint16_t len,
                                      uint16_t offset)
{
	uint8_t response[2] = { last_cycle_status_flags, last_cycle_ext_flags };
	return bt_gatt_attr_read(conn, attr, buf, len, offset,
	                         response, sizeof(response));
}

/* --- Device Time (0x001E) — read-only, open --- */
static ssize_t read_device_time(struct bt_conn *conn,
                                const struct bt_gatt_attr *attr,
                                void *buf, uint16_t len, uint16_t offset)
{
	int64_t ts = rtc_get_timestamp();
	uint32_t ts32 = (uint32_t)ts;
	return bt_gatt_attr_read(conn, attr, buf, len, offset,
	                         &ts32, sizeof(ts32));
}

/* ============================================
 * GATT Service Registration
 * ============================================ */
BT_GATT_SERVICE_DEFINE(fluxbot_svc,
    /* Service declaration */
    BT_GATT_PRIMARY_SERVICE(&uuid_svc),

    /* Device ID (read open, write auth) */
    BT_GATT_CHARACTERISTIC(&uuid_device_id.uuid,
        BT_GATT_CHRC_READ | BT_GATT_CHRC_WRITE,
        BT_GATT_PERM_READ | BT_GATT_PERM_WRITE_AUTHEN,
        read_device_id, write_device_id, NULL),
    BT_GATT_CUD("Device ID", BT_GATT_PERM_READ),

    /* Site ID (read open, write auth) */
    BT_GATT_CHARACTERISTIC(&uuid_site_id.uuid,
        BT_GATT_CHRC_READ | BT_GATT_CHRC_WRITE,
        BT_GATT_PERM_READ | BT_GATT_PERM_WRITE_AUTHEN,
        read_site_id, write_site_id, NULL),
    BT_GATT_CUD("Site ID", BT_GATT_PERM_READ),

    /* Battery mV (read only) */
    BT_GATT_CHARACTERISTIC(&uuid_battery.uuid,
        BT_GATT_CHRC_READ,
        BT_GATT_PERM_READ,
        read_battery, NULL, NULL),
    BT_GATT_CUD("Battery mV", BT_GATT_PERM_READ),

    /* Cycle Count (read only) */
    BT_GATT_CHARACTERISTIC(&uuid_cycle_cnt.uuid,
        BT_GATT_CHRC_READ,
        BT_GATT_PERM_READ,
        read_cycle_count, NULL, NULL),
    BT_GATT_CUD("Cycle Count", BT_GATT_PERM_READ),

    /* Last Collected (read open, write auth) */
    BT_GATT_CHARACTERISTIC(&uuid_last_coll.uuid,
        BT_GATT_CHRC_READ | BT_GATT_CHRC_WRITE,
        BT_GATT_PERM_READ | BT_GATT_PERM_WRITE_AUTHEN,
        read_last_collected, write_last_collected, NULL),
    BT_GATT_CUD("Last Collected", BT_GATT_PERM_READ),

    /* Cycle Data (notify only, CCC write auth) */
    BT_GATT_CHARACTERISTIC(&uuid_cycle_dat.uuid,
        BT_GATT_CHRC_NOTIFY,
        BT_GATT_PERM_NONE,
        NULL, NULL, NULL),
    BT_GATT_CUD("Cycle Data", BT_GATT_PERM_READ),
    BT_GATT_CCC(cycle_data_ccc_changed,
        BT_GATT_PERM_READ | BT_GATT_PERM_WRITE_AUTHEN),

    /* Cycle Request (write auth) */
    BT_GATT_CHARACTERISTIC(&uuid_cycle_req.uuid,
        BT_GATT_CHRC_WRITE,
        BT_GATT_PERM_WRITE_AUTHEN,
        NULL, write_cycle_request, NULL),
    BT_GATT_CUD("Cycle Request", BT_GATT_PERM_READ),

    /* Live Reading (read only) */
    BT_GATT_CHARACTERISTIC(&uuid_live_read.uuid,
        BT_GATT_CHRC_READ,
        BT_GATT_PERM_READ,
        read_live_reading, NULL, NULL),
    BT_GATT_CUD("Live Reading", BT_GATT_PERM_READ),

    /* Time Sync (write auth) */
    BT_GATT_CHARACTERISTIC(&uuid_time_sync.uuid,
        BT_GATT_CHRC_WRITE,
        BT_GATT_PERM_WRITE_AUTHEN,
        NULL, write_time_sync, NULL),
    BT_GATT_CUD("Time Sync", BT_GATT_PERM_READ),

    /* Status (read only) */
    BT_GATT_CHARACTERISTIC(&uuid_status.uuid,
        BT_GATT_CHRC_READ,
        BT_GATT_PERM_READ,
        read_status, NULL, NULL),
    BT_GATT_CUD("Status", BT_GATT_PERM_READ),

    /* Change Passkey (write auth) */
    BT_GATT_CHARACTERISTIC(&uuid_chg_pass.uuid,
        BT_GATT_CHRC_WRITE,
        BT_GATT_PERM_WRITE_AUTHEN,
        NULL, write_change_passkey, NULL),
    BT_GATT_CUD("Change Passkey", BT_GATT_PERM_READ),

    /* Servo Position (read open, write auth) */
    BT_GATT_CHARACTERISTIC(&uuid_servo_pos.uuid,
        BT_GATT_CHRC_READ | BT_GATT_CHRC_WRITE,
        BT_GATT_PERM_READ | BT_GATT_PERM_WRITE_AUTHEN,
        read_servo_pos, write_servo_pos, NULL),
    BT_GATT_CUD("Servo Position", BT_GATT_PERM_READ),

    /* Servo Hold (read open, write auth) */
    BT_GATT_CHARACTERISTIC(&uuid_servo_hld.uuid,
        BT_GATT_CHRC_READ | BT_GATT_CHRC_WRITE,
        BT_GATT_PERM_READ | BT_GATT_PERM_WRITE_AUTHEN,
        read_servo_hold, write_servo_hold, NULL),
    BT_GATT_CUD("Servo Hold", BT_GATT_PERM_READ),

    /* Servo Save Open (write auth) */
    BT_GATT_CHARACTERISTIC(&uuid_sv_open.uuid,
        BT_GATT_CHRC_WRITE,
        BT_GATT_PERM_WRITE_AUTHEN,
        NULL, write_sv_open, NULL),
    BT_GATT_CUD("Save Open Position", BT_GATT_PERM_READ),

    /* Servo Save Closed (write auth) */
    BT_GATT_CHARACTERISTIC(&uuid_sv_close.uuid,
        BT_GATT_CHRC_WRITE,
        BT_GATT_PERM_WRITE_AUTHEN,
        NULL, write_sv_close, NULL),
    BT_GATT_CUD("Save Closed Position", BT_GATT_PERM_READ),

    /* Servo Save Rest (write auth) */
    BT_GATT_CHARACTERISTIC(&uuid_sv_rest.uuid,
        BT_GATT_CHRC_WRITE,
        BT_GATT_PERM_WRITE_AUTHEN,
        NULL, write_sv_rest, NULL),
    BT_GATT_CUD("Save Rest Position", BT_GATT_PERM_READ),

    /* Wake Interval (minutes) */
    BT_GATT_CHARACTERISTIC(&uuid_wake_int.uuid,
        BT_GATT_CHRC_READ | BT_GATT_CHRC_WRITE,
        BT_GATT_PERM_READ_AUTHEN | BT_GATT_PERM_WRITE_AUTHEN,
        read_wake_interval, write_wake_interval, NULL),
    BT_GATT_CUD("Wake Interval (min)", BT_GATT_PERM_READ),

    /* Cycle Offset (minutes) */
    BT_GATT_CHARACTERISTIC(&uuid_cyc_off.uuid,
        BT_GATT_CHRC_READ | BT_GATT_CHRC_WRITE,
        BT_GATT_PERM_READ_AUTHEN | BT_GATT_PERM_WRITE_AUTHEN,
        read_cycle_offset, write_cycle_offset, NULL),
    BT_GATT_CUD("Cycle Offset (min)", BT_GATT_PERM_READ),

    /* Baseline Duration (minutes) */
    BT_GATT_CHARACTERISTIC(&uuid_bl_dur.uuid,
        BT_GATT_CHRC_READ | BT_GATT_CHRC_WRITE,
        BT_GATT_PERM_READ_AUTHEN | BT_GATT_PERM_WRITE_AUTHEN,
        read_baseline_duration, write_baseline_duration, NULL),
    BT_GATT_CUD("Baseline Duration (min)", BT_GATT_PERM_READ),

    /* Baseline Interval (seconds) */
    BT_GATT_CHARACTERISTIC(&uuid_bl_int.uuid,
        BT_GATT_CHRC_READ | BT_GATT_CHRC_WRITE,
        BT_GATT_PERM_READ_AUTHEN | BT_GATT_PERM_WRITE_AUTHEN,
        read_baseline_interval, write_baseline_interval, NULL),
    BT_GATT_CUD("Baseline Interval (sec)", BT_GATT_PERM_READ),

    /* Burst Duration (minutes) */
    BT_GATT_CHARACTERISTIC(&uuid_bu_dur.uuid,
        BT_GATT_CHRC_READ | BT_GATT_CHRC_WRITE,
        BT_GATT_PERM_READ_AUTHEN | BT_GATT_PERM_WRITE_AUTHEN,
        read_burst_duration, write_burst_duration, NULL),
    BT_GATT_CUD("Burst Duration (min)", BT_GATT_PERM_READ),

    /* Burst Interval (seconds) */
    BT_GATT_CHARACTERISTIC(&uuid_bu_int.uuid,
        BT_GATT_CHRC_READ | BT_GATT_CHRC_WRITE,
        BT_GATT_PERM_READ_AUTHEN | BT_GATT_PERM_WRITE_AUTHEN,
        read_burst_interval, write_burst_interval, NULL),
    BT_GATT_CUD("Burst Interval (sec)", BT_GATT_PERM_READ),

    /* Test Cycle (0x0018) — write to trigger test cycle */
    BT_GATT_CHARACTERISTIC(&uuid_test_cycle.uuid,
        BT_GATT_CHRC_WRITE,
        BT_GATT_PERM_WRITE_AUTHEN,
        NULL, write_test_cycle, NULL),
    BT_GATT_CUD("Test Cycle", BT_GATT_PERM_READ),

    /* Live Sample (0x0019) — notify with real-time samples */
    BT_GATT_CHARACTERISTIC(&uuid_live_sample.uuid,
        BT_GATT_CHRC_NOTIFY,
        BT_GATT_PERM_NONE,
        NULL, NULL, NULL),
    BT_GATT_CCC(live_sample_ccc_changed,
        BT_GATT_PERM_READ | BT_GATT_PERM_WRITE_AUTHEN),
    BT_GATT_CUD("Live Sample", BT_GATT_PERM_READ),

    /* Chamber Volume (0x001A) — read/write, auth (WRITE adds no attribute,
     * so no CCC offset moves) */
    BT_GATT_CHARACTERISTIC(&uuid_chamber_vol.uuid,
        BT_GATT_CHRC_READ | BT_GATT_CHRC_WRITE,
        BT_GATT_PERM_READ_AUTHEN | BT_GATT_PERM_WRITE_AUTHEN,
        read_chamber_volume, write_chamber_volume, NULL),
    BT_GATT_CUD("Chamber Volume mL", BT_GATT_PERM_READ),

    /* Chamber Area (0x001B) — read/write, auth */
    BT_GATT_CHARACTERISTIC(&uuid_chamber_area.uuid,
        BT_GATT_CHRC_READ | BT_GATT_CHRC_WRITE,
        BT_GATT_PERM_READ_AUTHEN | BT_GATT_PERM_WRITE_AUTHEN,
        read_chamber_area, write_chamber_area, NULL),
    BT_GATT_CUD("Chamber Area cm2", BT_GATT_PERM_READ),

    /* CO2 Calibrate (0x001C) — read/write, auth. Write 0x01 background cal,
     * 0x02 factory restore; read the 1-byte CO2_CAL_STATUS_*. Adding READ
     * adds no attribute, so no later CCC offset moves. */
    BT_GATT_CHARACTERISTIC(&uuid_co2_cal.uuid,
        BT_GATT_CHRC_READ | BT_GATT_CHRC_WRITE,
        BT_GATT_PERM_READ_AUTHEN | BT_GATT_PERM_WRITE_AUTHEN,
        read_co2_cal_status, write_co2_calibrate, NULL),
    BT_GATT_CUD("CO2 Calibrate", BT_GATT_PERM_READ),

    /* Last Cycle Status (0x001D) — read, open */
    BT_GATT_CHARACTERISTIC(&uuid_last_status.uuid,
        BT_GATT_CHRC_READ,
        BT_GATT_PERM_READ,
        read_last_cycle_status, NULL, NULL),
    BT_GATT_CUD("Last Cycle Status", BT_GATT_PERM_READ),

    /* Device Time (0x001E) — read, open */
    BT_GATT_CHARACTERISTIC(&uuid_device_time.uuid,
        BT_GATT_CHRC_READ,
        BT_GATT_PERM_READ,
        read_device_time, NULL, NULL),
    BT_GATT_CUD("Device Time", BT_GATT_PERM_READ),

    /* Servo Open Position (0x001F) — read, auth */
    BT_GATT_CHARACTERISTIC(&uuid_sv_open_us.uuid,
        BT_GATT_CHRC_READ,
        BT_GATT_PERM_READ_AUTHEN,
        read_servo_open_us, NULL, NULL),
    BT_GATT_CUD("Servo Open us", BT_GATT_PERM_READ),

    /* Servo Closed Position (0x0020) — read, auth */
    BT_GATT_CHARACTERISTIC(&uuid_sv_close_us.uuid,
        BT_GATT_CHRC_READ,
        BT_GATT_PERM_READ_AUTHEN,
        read_servo_closed_us, NULL, NULL),
    BT_GATT_CUD("Servo Closed us", BT_GATT_PERM_READ),

    /* Servo Rest Position (0x0021) — read, auth */
    BT_GATT_CHARACTERISTIC(&uuid_sv_rest_us.uuid,
        BT_GATT_CHRC_READ,
        BT_GATT_PERM_READ_AUTHEN,
        read_servo_rest_us, NULL, NULL),
    BT_GATT_CUD("Servo Rest us", BT_GATT_PERM_READ),

    /* Servo Rest Enabled (0x0025) — read/write, auth */
    BT_GATT_CHARACTERISTIC(&uuid_servo_rest_en.uuid,
        BT_GATT_CHRC_READ | BT_GATT_CHRC_WRITE,
        BT_GATT_PERM_READ_AUTHEN | BT_GATT_PERM_WRITE_AUTHEN,
        read_servo_rest_en, write_servo_rest_en, NULL),
    BT_GATT_CUD("Servo Rest Enabled", BT_GATT_PERM_READ),

    /* Servo Move Duration ms (0x0026) — read/write, auth */
    BT_GATT_CHARACTERISTIC(&uuid_servo_move_dur.uuid,
        BT_GATT_CHRC_READ | BT_GATT_CHRC_WRITE,
        BT_GATT_PERM_READ_AUTHEN | BT_GATT_PERM_WRITE_AUTHEN,
        read_servo_move_dur, write_servo_move_dur, NULL),
    BT_GATT_CUD("Servo Move Duration ms", BT_GATT_PERM_READ),

    /* Start Mode (0x0022) — read/write, auth */
    BT_GATT_CHARACTERISTIC(&uuid_start_mode.uuid,
        BT_GATT_CHRC_READ | BT_GATT_CHRC_WRITE,
        BT_GATT_PERM_READ_AUTHEN | BT_GATT_PERM_WRITE_AUTHEN,
        read_start_mode, write_start_mode, NULL),
    BT_GATT_CUD("Start Mode", BT_GATT_PERM_READ),

    /* Disconnect Reason (0x0023) — notify only */
    BT_GATT_CHARACTERISTIC(&uuid_disconnect_reason.uuid,
        BT_GATT_CHRC_NOTIFY,
        BT_GATT_PERM_NONE,
        NULL, NULL, NULL),
    BT_GATT_CCC(disconnect_reason_ccc_changed,
        BT_GATT_PERM_READ | BT_GATT_PERM_WRITE_AUTHEN),
    BT_GATT_CUD("Disconnect Reason", BT_GATT_PERM_READ),

    /* Lid State (0x0024) — read + notify, 1 byte: 0x00 open, 0x01 closed */
    BT_GATT_CHARACTERISTIC(&uuid_lid_state.uuid,
        BT_GATT_CHRC_READ | BT_GATT_CHRC_NOTIFY,
        BT_GATT_PERM_READ,
        read_lid_state, NULL, NULL),
    BT_GATT_CCC(lid_state_ccc_changed,
        BT_GATT_PERM_READ | BT_GATT_PERM_WRITE_AUTHEN),
    BT_GATT_CUD("Lid State", BT_GATT_PERM_READ),

    /* Live Readings Stream (0x0027) — notify only, 13-byte payload.
     * CCC immediately follows value (no CUD between) so the CCC
     * handler uses attr - 1 to recover the value attribute. */
    BT_GATT_CHARACTERISTIC(&uuid_live_stream.uuid,
        BT_GATT_CHRC_NOTIFY,
        BT_GATT_PERM_NONE,
        NULL, NULL, NULL),
    BT_GATT_CCC(live_stream_ccc_changed,
        BT_GATT_PERM_READ | BT_GATT_PERM_WRITE_AUTHEN),

    /* Idle Timeout sec (0x0028) — read/write, auth.
     * 0 = disabled (no auto-disconnect), otherwise [60, 3600]. */
    BT_GATT_CHARACTERISTIC(&uuid_idle_timeout.uuid,
        BT_GATT_CHRC_READ | BT_GATT_CHRC_WRITE,
        BT_GATT_PERM_READ_AUTHEN | BT_GATT_PERM_WRITE_AUTHEN,
        read_idle_timeout, write_idle_timeout, NULL),
    BT_GATT_CUD("Idle Timeout sec", BT_GATT_PERM_READ),

    /* Alarm (0x0029) — read/write, auth. Sticky data-loss alarm; write
     * 0xA5 to acknowledge. */
    BT_GATT_CHARACTERISTIC(&uuid_alarm.uuid,
        BT_GATT_CHRC_READ | BT_GATT_CHRC_WRITE,
        BT_GATT_PERM_READ_AUTHEN | BT_GATT_PERM_WRITE_AUTHEN,
        read_alarm, write_alarm, NULL),
    BT_GATT_CUD("Alarm", BT_GATT_PERM_READ),

    /* Last calibration (0x002B) — read, auth. The latest CO2 calibration
     * record (cal_log.h); the full history is CALLOG.CSV on the card. */
    BT_GATT_CHARACTERISTIC(&uuid_last_cal.uuid,
        BT_GATT_CHRC_READ,
        BT_GATT_PERM_READ_AUTHEN,
        read_last_cal, NULL, NULL),
    BT_GATT_CUD("Last Calibration", BT_GATT_PERM_READ),

    /* Unit and data-file identity (0x002A) — read, auth. Kept last so no
     * existing attribute index (and CCC offset) moves. */
    BT_GATT_CHARACTERISTIC(&uuid_identity.uuid,
        BT_GATT_CHRC_READ,
        BT_GATT_PERM_READ_AUTHEN,
        read_identity, NULL, NULL),
    BT_GATT_CUD("Data File Identity", BT_GATT_PERM_READ),

    /* Data files on the card (0x002C) — read, auth, long read. After
     * 0x002A for the same reason (no attribute index moves). */
    BT_GATT_CHARACTERISTIC(&uuid_data_files.uuid,
        BT_GATT_CHRC_READ,
        BT_GATT_PERM_READ_AUTHEN,
        read_data_files, NULL, NULL),
    BT_GATT_CUD("Data Files", BT_GATT_PERM_READ),

    /* Power Off (0x002D) — write, auth. After 0x002C, so no earlier
     * attribute index moves. */
    BT_GATT_CHARACTERISTIC(&uuid_power_off.uuid,
        BT_GATT_CHRC_WRITE,
        BT_GATT_PERM_WRITE_AUTHEN,
        NULL, write_power_off, NULL),
    BT_GATT_CUD("Power Off", BT_GATT_PERM_READ),

    /* New Data File (0x002E) — write, auth. Last, so no attribute index
     * moves. */
    BT_GATT_CHARACTERISTIC(&uuid_new_data_file.uuid,
        BT_GATT_CHRC_WRITE,
        BT_GATT_PERM_WRITE_AUTHEN,
        NULL, write_new_data_file, NULL),
    BT_GATT_CUD("New Data File", BT_GATT_PERM_READ),
);

/* ============================================
 * Connection Callbacks
 * ============================================ */
static void connected(struct bt_conn *conn, uint8_t err)
{
    if (err) {
        LOG_ERR("Connection failed: %d", err);
        return;
    }

    LOG_INF("BLE connected (MTU=%d, conn=%p)", bt_gatt_get_mtu(conn), (void *)conn);
    current_conn = bt_conn_ref(conn);
    authenticated = false;

    main_on_ble_connect();
}

/* Stop the per-session timers/work that push notifications at a live
 * connection: the live-stream timer, its pending push work, and the
 * lid-state poll. Called from disconnected() and, as a backstop, from
 * main's ble_cleanup — the 5 s disconnect grace can expire before the
 * link layer terminates, so ble_cleanup may run before disconnected()
 * has stopped these. All three stop primitives (k_timer_stop,
 * k_work_cancel, k_work_cancel_delayable) are safe to call when the
 * target is not running, so this is idempotent. */
void ble_service_stop_session_timers(void)
{
    ble_service_stop_live_stream_timer();
    k_work_cancel(&live_stream_push_work);
    k_work_cancel_delayable(&lid_state_poll_work);
}

static void disconnected(struct bt_conn *conn, uint8_t reason)
{
    LOG_INF("BLE disconnected (reason 0x%02x, conn=%p)", reason, (void *)conn);

    /* Abort the transfer FIRST so it releases its own conn ref while the
     * connection object is still alive (still held by current_conn below).
     * The transfer ref and the service's current_conn ref are two
     * independent refs on the same conn; each is released on its own path. */
    ble_transfer_abort();

    /* Clear current_conn atomically w.r.t. the notify handlers that snapshot
     * it under irq_lock, then drop the service's ref outside the lock. */
    struct bt_conn *to_unref;
    unsigned int key = irq_lock();
    to_unref = current_conn;
    current_conn = NULL;
    irq_unlock(key);
    if (to_unref) {
        bt_conn_unref(to_unref);
    }
    authenticated = false;
    test_cycle_active = false;
    last_live_read_time = 0;
    live_sample_subscribed = false;
    disconnect_reason_subscribed = false;
    lid_state_subscribed = false;
    live_stream_subscribed = false;
    ble_service_stop_session_timers();

    /* Release servo if held during calibration */
    if (cached_servo_hold) {
        servo_hold_enable(false);
        power_5v_enable(false);
        cached_servo_hold = 0;
    }

    main_on_ble_disconnect();
}

/* Tear down a connection that hit an authentication failure.
 * SMP state can get stuck after a wrong passkey or pairing timeout —
 * the only reliable recovery is to drop the connection so the device
 * returns to advertising. */
static void disconnect_on_auth_failure(struct bt_conn *conn,
                                       const char *src,
                                       enum bt_security_err err)
{
    LOG_WRN("Auth failure (%s, err=%d) — disconnecting", src, err);
    authenticated = false;
    bt_conn_disconnect(conn, BT_HCI_ERR_AUTH_FAIL);
}

static void security_changed(struct bt_conn *conn, bt_security_t level,
                             enum bt_security_err err)
{
    if (err) {
        disconnect_on_auth_failure(conn, "security_changed", err);
    } else {
        LOG_INF("Security level: %d", level);
        if (level >= BT_SECURITY_L3) {
            authenticated = true;
            LOG_INF("Authenticated (passkey verified)");
        }
    }
}

BT_CONN_CB_DEFINE(conn_callbacks) = {
    .connected = connected,
    .disconnected = disconnected,
    .security_changed = security_changed,
};

/* ============================================
 * Pairing Callbacks
 * ============================================ */
/* Note: this fires only if the firmware itself calls bt_conn_auth_cancel(),
 * which it never does. The wrong-passkey / SMP-timeout paths land in
 * pairing_failed() instead, which disconnects via disconnect_on_auth_failure().
 * Kept for completeness; intentionally does not disconnect. */
static void auth_cancel(struct bt_conn *conn)
{
    LOG_WRN("Pairing cancelled");
    authenticated = false;
}

static uint32_t auth_app_passkey(struct bt_conn *conn)
{
    ARG_UNUSED(conn);
    return passkey;
}

static struct bt_conn_auth_cb auth_callbacks = {
    .cancel = auth_cancel,
#if defined(CONFIG_BT_APP_PASSKEY)
    .app_passkey = auth_app_passkey,
#endif
};

static void pairing_complete(struct bt_conn *conn, bool bonded)
{
    LOG_INF("Pairing complete (bonded=%d)", bonded);
}

static void pairing_failed(struct bt_conn *conn, enum bt_security_err reason)
{
    disconnect_on_auth_failure(conn, "pairing_failed", reason);
}

static struct bt_conn_auth_info_cb auth_info_callbacks = {
    .pairing_complete = pairing_complete,
    .pairing_failed = pairing_failed,
};

/* ============================================
 * Public API
 * ============================================ */

int ble_service_init(const struct fluxbot_config *config)
{
    int ret;

    k_work_init_delayable(&lid_state_poll_work, lid_state_poll_work_handler);

    /* Live readings stream — dedicated workqueue + timer. Dedicated queue is
     * mandatory: the SoftDevice Controller's TX completion runs on the system
     * workqueue, so blocking it from there causes permanent -ENOMEM. */
    k_work_queue_init(&live_stream_workq);
    k_work_queue_start(&live_stream_workq, live_stream_workq_stack,
                       K_THREAD_STACK_SIZEOF(live_stream_workq_stack),
                       K_PRIO_PREEMPT(11), NULL);
    k_work_init(&live_stream_push_work, live_stream_push_handler);
    k_timer_init(&live_stream_timer, live_stream_timer_expiry, NULL);

    /* Convert ASCII passkey to numeric */
    passkey = (uint32_t)atoi(config->ble_passkey);

    /* Enable BLE stack */
    ret = bt_enable(NULL);
    if (ret) {
        LOG_ERR("BLE enable failed: %d", ret);
        return ret;
    }

    /* Load stored bonds and BLE identity from NVS.
     * CONFIG_BT_SETTINGS=y registers the BLE host with the settings
     * subsystem, but the actual data isn't read until settings_load()
     * runs. Without this call, the BLE identity is incomplete and
     * bt_le_ext_adv_create() fails with -EAGAIN. */
    ret = settings_load();
    if (ret) {
        LOG_ERR("Settings load failed: %d", ret);
        return ret;
    }

    /* Register auth callbacks (app_passkey callback provides the passkey) */
    ret = bt_conn_auth_cb_register(&auth_callbacks);
    if (ret) {
        LOG_ERR("Auth callback register failed: %d", ret);
        return ret;
    }

    ret = bt_conn_auth_info_cb_register(&auth_info_callbacks);
    if (ret) {
        LOG_ERR("Auth info callback register failed: %d", ret);
        return ret;
    }

    /* Set device name */
    ret = bt_set_name(config->device_id);
    if (ret) {
        LOG_WRN("Set name failed: %d", ret);
    }

    /* Initialize cached servo position from config rest position */
    cached_servo_pos = servo_get_rest_us();

    LOG_INF("BLE service initialized (passkey=%06u)", passkey);
    return 0;
}

/* Re-apply the parts of the config that ble_service_init() copied once:
 * the SMP passkey and the GAP device name. Called from main after a config
 * loads late (IDLE retry). The advert name and every GATT read already go
 * through main_get_config() and need nothing. */
void ble_service_apply_config(const struct fluxbot_config *cfg)
{
    ble_service_set_passkey((uint32_t)atoi(cfg->ble_passkey));
    int ret = bt_set_name(cfg->device_id);
    if (ret) {
        LOG_WRN("bt_set_name after late config load failed: %d", ret);
    }
}

int ble_service_start_advertising(void)
{
    return ble_advertising_start(main_get_config(),
                                 last_cycle_status_flags,
                                 last_cycle_ext_flags);
}

void ble_service_stop_advertising(void)
{
    ble_advertising_stop();
}

bool ble_service_is_connected(void)
{
    unsigned int key = irq_lock();
    bool connected = (current_conn != NULL);
    irq_unlock(key);
    return connected;
}

void ble_service_disconnect(void)
{
    /* Snapshot current_conn under irq_lock and take a ref so disconnected()
     * on the BT RX thread can't free it before bt_conn_disconnect(). */
    struct bt_conn *conn = NULL;
    unsigned int key = irq_lock();
    if (current_conn) {
        conn = bt_conn_ref(current_conn);
    }
    irq_unlock(key);
    if (!conn) {
        return;
    }
    bt_conn_disconnect(conn, BT_HCI_ERR_REMOTE_USER_TERM_CONN);
    bt_conn_unref(conn);
}

void ble_service_set_passkey(uint32_t new_passkey)
{
    passkey = new_passkey;
    LOG_INF("Passkey updated: %06u", passkey);
}

int ble_service_notify_live_sample(const struct sample_record *sample,
                                   uint8_t phase,
                                   uint8_t sample_index,
                                   uint8_t sample_total)
{
    if (!live_sample_subscribed || !live_sample_attr) {
        return -ENOTCONN;
    }

    /* Snapshot current_conn under irq_lock and take a ref so it can't be
     * freed between the check and bt_gatt_notify(). */
    struct bt_conn *conn = NULL;
    unsigned int key = irq_lock();
    if (current_conn) {
        conn = bt_conn_ref(current_conn);
    }
    irq_unlock(key);
    if (!conn) {
        return -ENOTCONN;
    }

    uint8_t buf[16];
    memcpy(buf, sample, sizeof(struct sample_record));  /* 13 bytes */
    buf[13] = phase;
    buf[14] = sample_index;
    buf[15] = sample_total;

    int err = bt_gatt_notify(conn, live_sample_attr, buf, sizeof(buf));
    bt_conn_unref(conn);
    return err;
}

int ble_service_notify_disconnect_reason(uint8_t reason)
{
    if (!disconnect_reason_subscribed || !disconnect_reason_attr) {
        return -ENOTCONN;
    }

    /* Snapshot current_conn under irq_lock and take a ref so it can't be
     * freed between the check and bt_gatt_notify(). */
    struct bt_conn *conn = NULL;
    unsigned int key = irq_lock();
    if (current_conn) {
        conn = bt_conn_ref(current_conn);
    }
    irq_unlock(key);
    if (!conn) {
        return -ENOTCONN;
    }
    int err = bt_gatt_notify(conn, disconnect_reason_attr, &reason, sizeof(reason));
    bt_conn_unref(conn);
    return err;
}

bool ble_service_power_off_requested(void)
{
    return power_off_requested();
}

void ble_service_power_off_reset(void)
{
    atomic_set(&power_off_pending, 0);
}

bool ble_service_wait_transfer_idle(int32_t timeout_ms)
{
    ble_transfer_abort();
    int64_t deadline = k_uptime_get() + timeout_ms;
    while (ble_transfer_busy()) {
        if (k_uptime_get() >= deadline) {
            return false;
        }
        k_sleep(K_MSEC(50));
    }
    return true;
}

void ble_service_test_cycle_complete(void)
{
    test_cycle_active = false;
    LOG_INF("Test cycle complete");
}

/* Run the queued CO2 calibration. Main thread only (connected loop, on
 * EVENT_CO2_CAL). Blocks for up to ~45 s; co2_sensor_calibrate() feeds the
 * watchdog. */
void ble_service_co2_cal_run(void)
{
	if (!co2_cal_in_progress()) {
		return;   /* stale event, nothing queued */
	}
	enum co2_cal_kind kind = co2_cal_pending_kind;
	const char *name = co2_sensor_cal_kind_name(kind);

	/* The record: when, what, the CO2 reading either side of the command,
	 * and the BME280 pressure and temperature it was made at (sensor
	 * pressure compensation is off, so the zero carries that pressure). */
	struct cal_record rec = {
		.version = CAL_RECORD_VERSION,
		.kind = (kind == CO2_CAL_FACTORY_RESTORE) ? CAL_KIND_FACTORY
							   : CAL_KIND_BACKGROUND,
		.timestamp = (uint32_t)rtc_get_timestamp(),
		.fw_major = APP_VERSION_MAJOR,
		.fw_minor = APP_VERSION_MINOR,
		.fw_patch = APP_PATCHLEVEL,
	};
	if (rtc_time_valid()) {
		rec.flags |= CAL_FLAG_RTC_VALID;
	}
	uint16_t co2, hum, pres;
	int16_t temp;
	uint8_t sflags;
	if (sensors_read_single(&co2, &temp, &hum, &pres, &sflags) == 0) {
		if (!(sflags & (SAMPLE_FLAG_CO2_ERROR | SAMPLE_FLAG_RANGE_ERROR))) {
			rec.co2_before = co2;
			rec.flags |= CAL_FLAG_BEFORE_VALID;
		}
		if (!(sflags & SAMPLE_FLAG_ENV_ERROR)) {
			rec.pressure = pres;
			rec.temperature = temp;
			rec.flags |= CAL_FLAG_ENV_VALID;
		}
	}

	int ret = co2_sensor_calibrate(kind);
	if (ret == 0) {
		atomic_set(&co2_cal_status, (kind == CO2_CAL_FACTORY_RESTORE)
			   ? CO2_CAL_STATUS_FACTORY_RESTORED : CO2_CAL_STATUS_BG_OK);
		LOG_INF("CO2 cal: %s succeeded", name);
	} else {
		atomic_set(&co2_cal_status, CO2_CAL_STATUS_FAILED);
		LOG_ERR("CO2 cal: %s FAILED (%d)", name, ret);
	}

	if (sensors_read_single(&co2, &temp, &hum, &pres, &sflags) == 0 &&
	    !(sflags & (SAMPLE_FLAG_CO2_ERROR | SAMPLE_FLAG_RANGE_ERROR))) {
		rec.co2_after = co2;
		rec.flags |= CAL_FLAG_AFTER_VALID;
	}
	rec.result = (uint8_t)atomic_get(&co2_cal_status);
	(void)cal_log_store(&rec);
}

/* A request whose event never reached the connected loop (a write racing
 * the end of a session) must not run in a later session and must not read
 * "in progress" forever. Called at BLE-mode entry and at ble_cleanup, after
 * EVENT_CO2_CAL is cleared. A calibration main is running cannot be
 * abandoned: both callers are on main. */
void ble_service_co2_cal_abandon(void)
{
	if (atomic_cas(&co2_cal_status, CO2_CAL_STATUS_IN_PROGRESS,
		       CO2_CAL_STATUS_FAILED)) {
		LOG_WRN("CO2 cal: request never ran (session ended), marked failed");
	}
}

void ble_service_set_last_cycle_status(uint8_t flags, uint8_t ext)
{
    last_cycle_status_flags = flags;
    last_cycle_ext_flags = ext;
}

/* Clear the lid-failure bits in the live last_cycle_status_flags value.
 * Called from servo.c after a successful lid op (hall confirmed) so the
 * app's "Lid stuck" badge recovers without waiting for a new cycle.
 * The persisted cycle on SD is unchanged — only the BLE-served value clears. */
void ble_service_clear_lid_status(void)
{
    last_cycle_status_flags &= ~(STATUS_LID_CLOSE_FAILED | STATUS_LID_OPEN_FAILED);
}
