/* SPDX-License-Identifier: MIT */
/*
 * Fluxbot - Test Cycle
 *
 * Body of the diagnostic test cycle: runs an accelerated baseline/burst
 * pair on demand from BLE and streams the samples back. Owns the
 * test_cycle_data buffer.
 */

#include <zephyr/kernel.h>
#include <zephyr/logging/log.h>

#include "test_cycle.h"
#include "app_event.h"
#include "cycle.h"
#include "sensors.h"
#include "servo.h"
#include "storage.h"
#include "rtc.h"
#include "power.h"
#include "ble_service.h"

LOG_MODULE_REGISTER(test_cycle, LOG_LEVEL_INF);

/* Test cycle config — hardcoded short durations for quick validation */
#define TEST_BASELINE_DURATION_MIN  1
#define TEST_BASELINE_INTERVAL_SEC  10
#define TEST_BURST_DURATION_MIN     1
#define TEST_BURST_INTERVAL_SEC     6

BUILD_ASSERT((TEST_BASELINE_DURATION_MIN * 60 / TEST_BASELINE_INTERVAL_SEC) <= MAX_BASELINE_SAMPLES,
	     "Test baseline count exceeds MAX_BASELINE_SAMPLES");
BUILD_ASSERT((TEST_BURST_DURATION_MIN * 60 / TEST_BURST_INTERVAL_SEC) <= MAX_BURST_SAMPLES,
	     "Test burst count exceeds MAX_BURST_SAMPLES");

static struct cycle_data test_cycle_data;

void test_cycle_run(void)
{
	LOG_INF("=== TEST CYCLE START ===");

	/* Derive test sample counts — does NOT modify app.config */
	uint16_t baseline_count = TEST_BASELINE_DURATION_MIN * 60
				/ TEST_BASELINE_INTERVAL_SEC;
	uint16_t burst_count = TEST_BURST_DURATION_MIN * 60
			     / TEST_BURST_INTERVAL_SEC;

	LOG_INF("Test config: %d baseline @ %ds, %d burst @ %ds",
		baseline_count, TEST_BASELINE_INTERVAL_SEC,
		burst_count, TEST_BURST_INTERVAL_SEC);

	/* Init test cycle */
	cycle_init(&test_cycle_data);
	test_cycle_data.start_timestamp = (uint32_t)rtc_get_timestamp();
	test_cycle_data.ext_flags = CYCLE_EXT_FLAG_TEST;

	/* Init sensors if not already running */
	sensors_init_minimal();

	/* Verify lid is open before baseline */
	if (power_hall_sensor_closed()) {
		LOG_WRN("Test baseline: lid unexpectedly closed, opening");
		if (servo_lid_open() != 0) {
			test_cycle_data.status_flags |= STATUS_LID_OPEN_FAILED;
			LOG_ERR("Test baseline lid recovery failed");
		}
	}

	/* === Baseline phase === */
	LOG_INF("Baseline phase: %d samples", baseline_count);
	uint16_t lid_mismatch = 0;
	for (uint16_t i = 0; i < baseline_count; i++) {
		int64_t t0 = k_uptime_get();
		sensors_take_single_sample(
			&test_cycle_data.baseline_samples[i],
			TEST_BASELINE_INTERVAL_SEC);

		/* Check lid state — baseline expects OPEN */
		if (power_hall_sensor_closed()) {
			test_cycle_data.baseline_samples[i].flags |=
				SAMPLE_FLAG_LID_UNEXPECTED;
			lid_mismatch++;
			if (lid_mismatch >= LID_DRIFT_CONSECUTIVE_BASELINE) {
				test_cycle_data.ext_flags |= CYCLE_EXT_FLAG_LID_DRIFTED;
			}
		} else {
			lid_mismatch = 0;
		}

		test_cycle_data.baseline_count = i + 1;
		power_feed_watchdog();

		ble_service_notify_live_sample(
			&test_cycle_data.baseline_samples[i],
			0x01,  /* phase: baseline */
			i,
			baseline_count);

		LOG_INF("Baseline [%d/%d] CO2=%d ppm",
			i + 1, baseline_count,
			test_cycle_data.baseline_samples[i].co2_ppm);

		if (i < baseline_count - 1) {
			int64_t elapsed = k_uptime_get() - t0;
			int64_t remain = (TEST_BASELINE_INTERVAL_SEC * 1000) - elapsed;
			if (remain > 0) {
				k_sleep(K_MSEC(remain));
			}
		}
	}

	/* === Close lid (same 3-attempt + hall sensor check as normal cycles) === */
	LOG_INF("Closing lid...");
	if (servo_lid_close() != 0) {
		test_cycle_data.status_flags |= STATUS_LID_CLOSE_FAILED;
		LOG_WRN("Lid close failed, continuing test cycle");
	}

	/* === Burst phase === */
	LOG_INF("Burst phase: %d samples", burst_count);
	lid_mismatch = 0;
	for (uint16_t i = 0; i < burst_count; i++) {
		int64_t t0 = k_uptime_get();
		sensors_take_single_sample(
			&test_cycle_data.burst_samples[i],
			TEST_BURST_INTERVAL_SEC);

		/* Check lid state — burst expects CLOSED */
		if (!power_hall_sensor_closed()) {
			test_cycle_data.burst_samples[i].flags |=
				SAMPLE_FLAG_LID_UNEXPECTED;
			lid_mismatch++;
			if (lid_mismatch >= LID_DRIFT_CONSECUTIVE_BURST) {
				test_cycle_data.ext_flags |= CYCLE_EXT_FLAG_LID_DRIFTED;
			}
		} else {
			lid_mismatch = 0;
		}

		test_cycle_data.burst_count = i + 1;
		power_feed_watchdog();

		ble_service_notify_live_sample(
			&test_cycle_data.burst_samples[i],
			0x02,  /* phase: burst */
			i,
			burst_count);

		LOG_INF("Burst [%d/%d] CO2=%d ppm",
			i + 1, burst_count,
			test_cycle_data.burst_samples[i].co2_ppm);

		if (i < burst_count - 1) {
			int64_t elapsed = k_uptime_get() - t0;
			int64_t remain = (TEST_BURST_INTERVAL_SEC * 1000) - elapsed;
			if (remain > 0) {
				k_sleep(K_MSEC(remain));
			}
		}
	}

	/* === Open lid (same 3-attempt + hall sensor check as normal cycles) === */
	LOG_INF("Opening lid...");
	if (servo_lid_open() != 0) {
		test_cycle_data.status_flags |= STATUS_LID_OPEN_FAILED;
		LOG_WRN("Lid open failed");
	}

	/* === Save cycle to SD === */
	LOG_INF("Saving test cycle to SD...");
	/* clear-before / clear-after: see save_current_cycle() in main.c */
	k_event_clear(&app_events, EVENT_SAVE_COMPLETE);
	if (storage_queue_write(&test_cycle_data) == 0) {
		k_event_wait(&app_events, EVENT_SAVE_COMPLETE, false,
			     K_SECONDS(30));
		k_event_clear(&app_events, EVENT_SAVE_COMPLETE);
	} else {
		LOG_ERR("Test cycle save not queued");
	}

	/* Update BLE with test cycle status */
	ble_service_set_last_cycle_status(test_cycle_data.status_flags, test_cycle_data.ext_flags);

	/* Signal complete */
	ble_service_test_cycle_complete();

	LOG_INF("=== TEST CYCLE COMPLETE ===");
}
