/* SPDX-License-Identifier: MIT */
/*
 * Fluxbot - BLE Advertising
 *
 * Extended advertising on Coded PHY (S8 default), with manufacturer
 * data including device-id hash, battery, cycle count, and last cycle
 * status.
 */

#ifndef FLUXBOT_BLE_ADVERTISING_H
#define FLUXBOT_BLE_ADVERTISING_H

#include <stdint.h>

struct fluxbot_config;

/* Mode byte values. 0x01 and 0x04 are reserved and never emitted. */
#define BLE_MODE_NORMAL     0x00
#define BLE_MODE_ERROR      0x02
#define BLE_MODE_LOW_POWER  0x03
#define BLE_MODE_DEFAULTS   0x05  /* config never loaded from SD; saves disabled */

uint8_t ble_device_mode(uint8_t last_cycle_status_flags, uint16_t battery_mv);

/* Selects PHY from config->ble_phy. */
int  ble_advertising_start(const struct fluxbot_config *config,
                           uint8_t last_cycle_status_flags,
                           uint8_t last_cycle_ext_flags);

void ble_advertising_stop(void);

#endif /* FLUXBOT_BLE_ADVERTISING_H */
