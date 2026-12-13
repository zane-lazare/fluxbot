/* SPDX-License-Identifier: MIT */
/*
 * Fluxbot - Application Event Interface
 *
 * Shared event flags for inter-module communication.
 * Modules post events directly via main_post_event() instead of
 * using extern callback functions for simple notifications.
 *
 * Callbacks that also set state (BLE connect/disconnect, save result)
 * remain as functions in main.c.
 */

#ifndef FLUXBOT_APP_EVENT_H
#define FLUXBOT_APP_EVENT_H

#include <zephyr/sys/util.h>    /* BIT() */
#include <stdint.h>

/*
 * Event flags (posted to the main state machine)
 *
 * Lifecycle contract — ALL waits on app_events use reset=false.
 * k_event_wait(reset=true) zeroes all 32 bits before waiting, which
 * destroys unrelated pending events. Each bit is
 * cleared only by its consumer, at the clear point listed below:
 *
 *   EVENT_REED_SWITCH      user intent — clear when acting on it
 *                          (entering BLE mode); residue cleared at
 *                          BLE-mode exit (ble_cleanup slate clear)
 *   EVENT_BLE_CONNECTED    edge — clear at consumption in the
 *                          advertising loop
 *   EVENT_BLE_DISCONNECTED edge — clear at consumption in the
 *                          connected loop
 *   EVENT_SAVE_COMPLETE    request/response — clear BEFORE queueing
 *                          the save (a stale completion must not
 *                          satisfy the new wait), clear again after
 *                          consuming
 *   EVENT_TEST_CYCLE       user intent — clear at consumption in the
 *                          connected loop
 *   EVENT_BLE_ACTIVITY     activity ping — clear at each idle-deadline
 *                          evaluation in the connected loop
 *   EVENT_CO2_CAL          user intent — clear at consumption in the
 *                          connected loop; residue cleared at BLE-mode
 *                          entry and at exit (ble_cleanup slate clear),
 *                          where a request that never ran is marked failed
 *   EVENT_POWER_OFF        user intent — clear at consumption in the
 *                          connected loop; residue cleared at BLE-mode
 *                          exit (ble_cleanup slate clear). The request
 *                          itself is the ble_service flag, read at exit
 *                          and cleared at BLE-mode entry, so a clear of
 *                          this bit never loses it
 *   EVENT_CYCLE_END        request/response — posted on the BT RX thread
 *                          by main_end_interrupted_cycle(), which waits on
 *                          a semaphore; clear at consumption in the
 *                          connected loop, or by the waiter when it gives
 *                          up; residue cleared at BLE-mode entry and exit
 *
 * Adding a bit? Classify it (user intent / edge / request-response /
 * activity ping) and document its clear point here.
 */
#define EVENT_REED_SWITCH       BIT(1)
#define EVENT_BLE_CONNECTED     BIT(2)
#define EVENT_BLE_DISCONNECTED  BIT(3)
#define EVENT_SAVE_COMPLETE     BIT(5)
#define EVENT_TEST_CYCLE        BIT(8)
#define EVENT_BLE_ACTIVITY      BIT(9)
#define EVENT_CO2_CAL           BIT(10)
#define EVENT_POWER_OFF         BIT(11)
#define EVENT_CYCLE_END         BIT(12)

/*
 * Post one or more event flags to the main state machine.
 * Safe to call from any thread context (including ISRs).
 */
void main_post_event(uint32_t events);

/*
 * Main event object — exposed so modules that wait on events
 * (e.g. test_cycle.c waiting for EVENT_SAVE_COMPLETE) can call
 * k_event_wait() directly without routing through main.c.
 */
extern struct k_event app_events;

#endif /* FLUXBOT_APP_EVENT_H */
