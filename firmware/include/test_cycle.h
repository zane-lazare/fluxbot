/* SPDX-License-Identifier: MIT */
/*
 * Fluxbot - Test Cycle
 *
 * Diagnostic test cycle triggered via the BLE Test Cycle characteristic.
 * Runs synchronously while connected; streams live samples and saves
 * the result to SD with the CYCLE_EXT_FLAG_TEST flag set.
 */

#ifndef FLUXBOT_TEST_CYCLE_H
#define FLUXBOT_TEST_CYCLE_H

/* Run the diagnostic test cycle synchronously. Caller must be in
 * BLE_MODE (connected + authenticated). */
void test_cycle_run(void);

#endif /* FLUXBOT_TEST_CYCLE_H */
