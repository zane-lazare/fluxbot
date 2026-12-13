/* SPDX-License-Identifier: MIT */
/*
 * Fluxbot - BLE Service
 *
 * Custom GATT service for device management and data transfer.
 * Uses Coded PHY (S8) for extended range through vegetation.
 * Passkey pairing without bonding — authenticates every connection.
 *
 * Service UUID: FLUX0001-0001-1000-8000-00805F9B34FB
 */

#ifndef FLUXBOT_BLE_SERVICE_H
#define FLUXBOT_BLE_SERVICE_H

#include <stdbool.h>
#include <stdint.h>
#include "sensors.h"

/* Forward declaration */
struct fluxbot_config;

/*
 * Initialize BLE stack, register GATT service, configure security.
 * Must be called after config is loaded (needs passkey and PHY config).
 * Returns 0 on success, negative errno on failure.
 */
int ble_service_init(const struct fluxbot_config *config);

/*
 * Re-apply the parts of the config that ble_service_init() copied once
 * (SMP passkey, GAP device name). Call after a config loads late.
 */
void ble_service_apply_config(const struct fluxbot_config *cfg);

/*
 * Start BLE advertising.
 * Uses configured PHY (Coded S8 by default).
 * Advertising data includes device name and manufacturer data.
 */
int ble_service_start_advertising(void);

/*
 * Stop BLE advertising.
 */
void ble_service_stop_advertising(void);

/*
 * Disconnect the current BLE connection (if any).
 */
void ble_service_disconnect(void);

/* True while the service holds a connection (set in connected(), cleared in
 * disconnected() on the BT RX thread). */
bool ble_service_is_connected(void);

/*
 * Stop the per-session notification timers/work (live-stream timer +
 * pending push work + lid-state poll). Idempotent — safe to call when
 * already stopped. disconnected() calls this; ble_cleanup calls it as a
 * backstop for when disconnected() didn't run before the session tore down.
 */
void ble_service_stop_session_timers(void);

/*
 * Update the passkey used for pairing.
 * Takes effect on the next connection.
 */
void ble_service_set_passkey(uint32_t passkey);

/**
 * Send a live sample notification to the connected client.
 * @return 0 on success, -ENOTCONN if not connected or not subscribed
 */
int ble_service_notify_live_sample(const struct sample_record *sample,
                                   uint8_t phase,
                                   uint8_t sample_index,
                                   uint8_t sample_total);

/**
 * Mark test cycle as complete. Clears the active flag.
 */
void ble_service_test_cycle_complete(void);

/**
 * Run the CO2 calibration queued by a 0x001C write. Main thread only;
 * blocks for up to ~45 s and feeds the watchdog.
 */
void ble_service_co2_cal_run(void);

/**
 * Mark a queued-but-never-run CO2 calibration as failed. Main thread,
 * at BLE-mode entry and exit.
 */
void ble_service_co2_cal_abandon(void);

/**
 * Power Off (0x002D): true once an accepted write has asked for System OFF.
 * Read by main at BLE-mode exit; cleared by ble_service_power_off_reset()
 * at BLE-mode entry. While set, test cycle and CO2 calibration writes are
 * refused (ATT 0xFE).
 */
bool ble_service_power_off_requested(void);
void ble_service_power_off_reset(void);

/**
 * Abort any cycle transfer and wait up to timeout_ms for the transfer
 * workqueue to finish its current step, so it holds no SD mount.
 * @return true when the transfer is idle.
 */
bool ble_service_wait_transfer_idle(int32_t timeout_ms);

/**
 * Update the last cycle status flags.
 * Called from main.c after each cycle save.
 * Used by read_status() and advertising mode byte.
 */
void ble_service_set_last_cycle_status(uint8_t flags, uint8_t ext);

/* Clear lid-failure bits in the live last_cycle_status_flags value.
 * Called by servo.c after a successful lid op so the app badge recovers. */
void ble_service_clear_lid_status(void);

/* Disconnect reason codes (written to DISCONNECT_REASON before disconnect) */
#define DISCONNECT_REASON_IDLE_TIMEOUT  0x01
#define DISCONNECT_REASON_LOW_BATTERY   0x02
#define DISCONNECT_REASON_DFU_REBOOT    0x03
#define DISCONNECT_REASON_REED_SWITCH   0x04
#define DISCONNECT_REASON_POWER_OFF     0x05  /* app asked for System OFF (0x002D) */

/**
 * Send a disconnect reason notification to the connected client.
 * Call before ble_service_disconnect() so the client can read the reason.
 * @return 0 on success, -ENOTCONN if not connected or not subscribed
 */
int ble_service_notify_disconnect_reason(uint8_t reason);

/**
 * Push one live readings stream notification (0x0027).
 * Used by the internal periodic timer; exposed so callers can also trigger
 * a one-shot push if needed. No-op when not connected, not subscribed, or
 * while a test cycle or a CO2 calibration is active.
 * @return 0 on success or skipped, negative errno on notify failure.
 */
int ble_service_push_live_stream(void);

#endif /* FLUXBOT_BLE_SERVICE_H */
