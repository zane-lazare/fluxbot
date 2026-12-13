/* SPDX-License-Identifier: MIT */
/*
 * Fluxbot - Servo Module
 * Controls lid mechanism via PWM with spring-detent positions.
 *
 * Each operation follows this sequence:
 *   1. Output PWM at target position
 *   2. Wait for spring to engage (~500ms)
 *   3. Output PWM at rest position (prevents rebound on power cut)
 *   4. Wait briefly (~200ms)
 *   5. Stop PWM output
 *
 * Caller is responsible for 5V rail enable/disable (power.c).
 * Servo functions block until the full sequence completes.
 */

#ifndef FLUXBOT_SERVO_H
#define FLUXBOT_SERVO_H

#include <stdint.h>

/* Forward declaration */
struct fluxbot_config;

/*
 * Initialize servo PWM hardware.
 * Does not move servo — just configures the PWM peripheral.
 * Returns 0 on success, negative errno on failure.
 */
int servo_init(void);

/*
 * Open the lid.
 * Runs full sequence: open position → wait → rest → wait → stop PWM.
 * Blocks for ~700ms. 5V rail must be enabled before calling.
 * Returns 0 on success, negative errno on failure.
 */
int servo_open_lid(void);

/*
 * Close the lid.
 * Runs full sequence: closed position → wait → rest → wait → stop PWM.
 * Blocks for ~700ms. 5V rail must be enabled before calling.
 * Returns 0 on success, negative errno on failure.
 */
int servo_close_lid(void);

/*
 * Set servo to arbitrary position (for BLE calibration).
 * Position in microseconds (typically 500–2500 µs).
 * Does NOT run the rest sequence — stays at position.
 * 5V rail must be enabled, and servo_hold_enable() should be active.
 * Returns 0 on success, negative errno on failure.
 */
int servo_set_position(uint16_t pulse_us);

/*
 * Enable/disable continuous PWM hold (for calibration mode).
 * When enabled, PWM stays active so the servo holds position.
 * When disabled, PWM is stopped (servo goes limp).
 */
int servo_hold_enable(bool enable);

/*
 * Load position values from config.
 * Called at init and after config changes.
 */
void servo_load_config(const struct fluxbot_config *config);

/*
 * Get the configured rest position (microseconds).
 * Used by BLE service to initialize cached_servo_pos.
 */
uint16_t servo_get_rest_us(void);

/*
 * Seed the internal position tracker from a known physical state.
 * Call before the first move after boot, and before any retry
 * attempt, so smooth_move() interpolates correctly instead of
 * skipping when its tracker happens to match the target.
 */
void servo_seed_position(bool is_closed);

/*
 * Close the lid: enable 5 V rail, command servo, verify via hall sensor,
 * disable rail. Retries up to 3 times on hall-verification failure.
 * Logs each attempt. Returns 0 on success, -EIO after 3 failures.
 *
 * This is the high-level lid operation called by the state machine.
 * Use servo_close_lid() directly only for low-level calibration paths
 * that manage the rail and verification themselves.
 */
int servo_lid_close(void);

/*
 * Open the lid: enable 5 V rail, command servo, verify via hall sensor,
 * disable rail. Retries up to 3 times on hall-verification failure.
 * Logs each attempt. Returns 0 on success, -EIO after 3 failures.
 */
int servo_lid_open(void);

#endif /* FLUXBOT_SERVO_H */
