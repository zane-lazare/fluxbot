/* SPDX-License-Identifier: MIT */
/*
 * Fluxbot - Power Management Module
 *
 * Controls (pins as in the default overlay):
 *   - 5V buck converter enable (D2/P0.28) — servo power
 *   - SD card power FET (D6/P1.11) — SD card power gate
 *   - Battery voltage ADC (D3/P0.29, AIN5) — via resistor divider
 *   - Hall effect sensor (D3/P0.29) — shared with battery ADC
 *   - Reed switch interrupt (D1/P0.03) — manual wake
 *   - Watchdog timer
 *
 * Pin D3 is shared between battery ADC and hall sensor:
 *   - Lid open:   D3 reads battery voltage through 1M/330K divider
 *   - Lid closed:  Hall sensor grounds D3 through 330K (~0V)
 *   - Call power_hall_sensor_closed() to check lid state
 *   - Call power_get_battery_mv() only when lid is known to be open
 *
 * Hardware GPIO pins are referenced via device tree aliases.
 * Missing nodes are handled gracefully (functions return safe
 * defaults) so the module works on prototyping boards without
 * the full power circuit.
 */

#ifndef FLUXBOT_POWER_H
#define FLUXBOT_POWER_H

#include <stdint.h>
#include <stdbool.h>

/*
 * Battery thresholds (pack voltage in millivolts)
 */
#define BATTERY_WARNING_MV     10200    /* Set flag, continue (3.40 V/cell) */
#define BATTERY_CRITICAL_MV     9000    /* Graceful shutdown (3.00 V/cell) */
#define BATTERY_HARD_CUTOFF_MV  8400    /* BMS disconnects (2.80 V/cell) */
#define BATTERY_PLAUSIBLE_MIN_MV 4000   /* Below this = no/dead battery; reading not actionable (1.33 V/cell on 3S) */

/*
 * A battery reading below the plausibility floor means no real battery is
 * present (absent, dead, or an invalid shared-D2 reading) — NOT a low battery.
 * Use this in place of `mv > 0` at every battery-threshold check so an invalid
 * reading can never trigger a shutdown or a low-battery flag.
 */
static inline bool power_battery_present(uint16_t mv)
{
	return mv >= BATTERY_PLAUSIBLE_MIN_MV;
}

/*
 * ADC voltage divider parameters
 * Vbat --- 1M --- ADC pin --- 330K --- GND
 * Divider ratio: 330K / (1M + 330K) ≈ 0.2481
 * 12.6V pack → 3.13V at ADC
 */
#define DIVIDER_R_HIGH      1000000     /* 1M ohm */
#define DIVIDER_R_LOW       330000      /* 330K ohm (as fitted on fluxbot_dev rev 1.0, R5) */

/*
 * Initialize power management hardware.
 * Configures GPIO outputs, ADC, watchdog.
 * Returns 0 on success, negative errno on failure.
 */
int power_init(void);

/*
 * Enable/disable the 5V buck converter (servo power).
 * Pin D1 with 10K pulldown (default off).
 */
void power_5v_enable(bool enable);

/*
 * Enable/disable SD card power via P-FET.
 * Pin D6.
 */
void power_sd_enable(bool enable);

/*
 * Read battery pack voltage in millivolts.
 * Uses ADC on D3 with voltage divider compensation.
 *
 * NOTE: Only valid when lid is open (hall sensor not grounding D3).
 * Returns 0 if ADC is not available (prototyping boards).
 */
uint16_t power_get_battery_mv(void);

/*
 * Battery voltage for reporting (Battery and Status characteristics, the
 * advert, the boot gate and the per-sample log). With the lid open (hall
 * not closed) it reads the pin like power_get_battery_mv() and remembers
 * the value if plausible. With the lid closed the pin reads the hall line,
 * so it returns the last plausible lid-open reading instead, or 0
 * ("unknown") if there has been none since boot. It never opens the lid.
 */
uint16_t power_get_battery_mv_reported(void);

/*
 * Rolling 5-slot median filter for battery readings.
 *
 * Push only lid-open reads (baseline phase or fresh post-burst reads at
 * save time). Burst-phase reads are invalid (D3 shared with hall sensor)
 * and must be excluded. Readings of 0 (ADC unavailable / failed) are
 * skipped by push().
 *
 * The ring does not reset across cycles — it is a true rolling window of
 * the last 5 valid reads.
 */
void     power_battery_ring_push(uint16_t mv);
uint16_t power_battery_ring_median(void);
uint8_t  power_battery_ring_count(void);


/*
 * Check if the hall effect sensor indicates lid is closed.
 * Reads D2 as digital input — LOW means magnet present (closed).
 *
 * Returns true if lid is closed, false if open or sensor unavailable.
 */
bool power_hall_sensor_closed(void);

/*
 * Check if the reed switch is currently active (magnet present).
 * Returns true if active, false if inactive or not configured.
 */
bool power_is_reed_active(void);

/*
 * Cancel any pending reed switch disconnect work.
 * Call from handle_ble_mode() at entry to prevent a stale disconnect
 * from the ISR that triggered BLE mode entry from tearing down the
 * connection that is about to be established.
 */
void power_cancel_reed_disconnect(void);

/*
 * Configure wake sources (reed switch interrupt).
 * Sets up GPIO interrupts that post events to the main state machine.
 * Call after all other init is complete.
 */
void power_setup_wake_sources(void);

/*
 * Feed the watchdog timer.
 * Must be called periodically (within the 30-second timeout).
 */
void power_feed_watchdog(void);

/*
 * Set up and start the watchdog timer.
 * Returns 0 on success, negative errno on failure.
 */
int power_setup_watchdog(uint32_t timeout_ms);

/*
 * Enter lowest power state (System OFF).
 * Only reed switch can recover (via GPIO SENSE).
 * This function does not return.
 */
void power_system_off(void);

/*
 * True when this boot was a wake from System OFF (RESETREAS OFF bit, i.e.
 * the reed pin's GPIO DETECT). The register is read and cleared in
 * power_init(), so call this after it.
 */
bool power_woke_from_system_off(void);

#endif /* FLUXBOT_POWER_H */
