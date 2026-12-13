/* SPDX-License-Identifier: MIT */
/*
 * Fluxbot - BLE Cycle Data Transfer
 *
 * Chunked notify pipeline for the Cycle Data characteristic. Runs on
 * a dedicated workqueue (NOT the system wq — see ble_transfer.c for
 * why) with retry on -ENOMEM.
 */

#ifndef FLUXBOT_BLE_TRANSFER_H
#define FLUXBOT_BLE_TRANSFER_H

#include <stdbool.h>
#include <stdint.h>

struct bt_conn;
struct bt_gatt_attr;

/* Begin chunked Cycle Data transfer. Lazily starts the dedicated
 * transfer workqueue on first call. */
int  ble_transfer_start(struct bt_conn *conn,
                        const struct bt_gatt_attr *cycle_data_attr,
                        uint16_t start_cycle, uint16_t end_cycle);

/* Begin a transfer from data file list entry index (the 9-byte Cycle
 * Request): chunk header v2, cycles first..last clamped to the file's
 * count, an end marker when it ends without a final record chunk. The
 * caller has checked index, first and the known count. */
int  ble_transfer_start_file(struct bt_conn *conn,
                             const struct bt_gatt_attr *cycle_data_attr,
                             uint8_t index, uint32_t first, uint32_t last);

/* Idempotent. Safe to call from disconnected(). */
void ble_transfer_abort(void);

/* True while a transfer is active or its work item is still running (an
 * aborted transfer finishes its current step first). */
bool ble_transfer_busy(void);

#endif /* FLUXBOT_BLE_TRANSFER_H */
