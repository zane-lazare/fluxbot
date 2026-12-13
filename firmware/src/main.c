/* SPDX-License-Identifier: MIT */
/*
 * Fluxbot - Soil CO2 Flux Sensor
 * Continuous System ON state machine with k_sleep/k_event_wait timing.
 *
 * Architecture:
 * The device stays in System ON after boot. A while(1) state machine
 * loop dispatches to state handlers. Timing uses k_event_wait() timeouts
 * and k_sleep() instead of DS3231 alarm interrupts. The RTC (DS3231 or
 * DS1307) provides wall-clock timestamps only.
 *
 * Threading model:
 * - Idle: Main thread blocks on k_event_wait() with timeout.
 * - Baseline/Burst: Main thread loops with k_sleep().
 * - BLE mode: Full threading — BLE stack, storage thread.
 */

#include <zephyr/kernel.h>
#include <zephyr/logging/log.h>
#include <zephyr/drivers/gpio.h>
#include <string.h>
#include <stdlib.h>

#ifdef CONFIG_BOOTLOADER_MCUBOOT
#include <zephyr/dfu/mcuboot.h>
#endif

#include "config.h"
#include "cycle.h"
#include "storage.h"
#include "alarm.h"
#include "sensors.h"
#include "co2_sensor.h"
#include "servo.h"
#include "power.h"
#include "ble_service.h"
#include "rtc.h"
#include "app_event.h"
#include "test_cycle.h"

LOG_MODULE_REGISTER(main, LOG_LEVEL_INF);

#include <zephyr/app_version.h>

/* Forward declaration: defined near main() below, needed by the IDLE-entry
 * retry helper (retry_boot_loads()) defined ahead of handle_idle(). */
static void apply_config_after_load(void);
static void note_settings_marker(void);
static void mark_cycle_start_for_settings(void);

/* Status LEDs — lit only in BLE mode. Blue (led2) shows advertising /
 * connected; red (led0) flashes when the data-loss alarm is latched. The
 * enclosure hides them in the field, so this is bench feedback; the app
 * carries the alarm there. */
#define HAS_LED_BLE   DT_NODE_EXISTS(DT_ALIAS(led2))
#define HAS_LED_ALARM DT_NODE_EXISTS(DT_ALIAS(led0))
#if HAS_LED_BLE
static const struct gpio_dt_spec ble_led = GPIO_DT_SPEC_GET(DT_ALIAS(led2), gpios);
#endif
#if HAS_LED_ALARM
static const struct gpio_dt_spec alarm_led = GPIO_DT_SPEC_GET(DT_ALIAS(led0), gpios);
#endif

static void led_init(void)
{
#if HAS_LED_BLE
	if (gpio_is_ready_dt(&ble_led)) {
		gpio_pin_configure_dt(&ble_led, GPIO_OUTPUT_INACTIVE);
	}
#endif
#if HAS_LED_ALARM
	if (gpio_is_ready_dt(&alarm_led)) {
		gpio_pin_configure_dt(&alarm_led, GPIO_OUTPUT_INACTIVE);
	}
#endif
}

static void led_set(bool on)
{
#if HAS_LED_BLE
	gpio_pin_set_dt(&ble_led, on ? 1 : 0);
#else
	ARG_UNUSED(on);
#endif
}

/* Toggle the blue LED; returns its new state. */
static bool led_toggle(void)
{
#if HAS_LED_BLE
	gpio_pin_toggle_dt(&ble_led);
	return gpio_pin_get_dt(&ble_led) > 0;
#else
	return false;
#endif
}

static void led_alarm_set(bool on)
{
#if HAS_LED_ALARM
	gpio_pin_set_dt(&alarm_led, on ? 1 : 0);
#else
	ARG_UNUSED(on);
#endif
}

#define ALARM_FLASH_MS 150

/* Three red flashes at BLE-mode entry when the alarm is latched. */
static void led_alarm_announce(void)
{
	if (!alarm_flags()) {
		return;
	}
	for (int i = 0; i < 3; i++) {
		led_alarm_set(true);
		k_sleep(K_MSEC(ALARM_FLASH_MS));
		led_alarm_set(false);
		k_sleep(K_MSEC(ALARM_FLASH_MS));
	}
}

/* Unattended alarm blink: one short red flash every 30 s while the alarm is
 * latched. Timer-driven (expiry runs in ISR context, a plain GPIO write) so
 * the state machine's waits are untouched; about 0.1 % duty. */
#define ALARM_BLINK_PERIOD K_SECONDS(30)
#define ALARM_BLINK_MS     30

static void alarm_blink_off(struct k_timer *t)
{
	ARG_UNUSED(t);
	led_alarm_set(false);
}
K_TIMER_DEFINE(alarm_blink_off_timer, alarm_blink_off, NULL);

static void alarm_blink(struct k_timer *t)
{
	ARG_UNUSED(t);
	if (alarm_flags()) {
		led_alarm_set(true);
		k_timer_start(&alarm_blink_off_timer, K_MSEC(ALARM_BLINK_MS), K_NO_WAIT);
	}
}
K_TIMER_DEFINE(alarm_blink_timer, alarm_blink, NULL);

/*
 * Timeouts
 */
#define BLE_ADV_TIMEOUT_MIN     10

/* Cap every blocking wait at this many seconds so the watchdog is fed at
 * least this often. The WDT cannot be paused once started and its budget can
 * be as low as 360 s (wake_interval_min=1), so the IDLE wait, the baseline and
 * burst inter-sample waits, and the BLE connected loop slice their waits to
 * this bound. */
#define WDT_FEED_SLICE_SEC      60

/*
 * Application states
 */
enum app_state {
	STATE_BOOT,
	STATE_IDLE,
	STATE_BASELINE,
	STATE_BURST,
	STATE_SAVE,
	STATE_BLE_MODE,
	STATE_SHUTDOWN,
};

/*
 * Application context — lives in regular static RAM.
 * Survives between cycles (System ON), lost on reset/shutdown.
 */
static struct {
	enum app_state state;
	struct fluxbot_config config;
	/* Schedule the running cycle started with. Copied from config at every
	 * cycle start (snapshot_cycle_schedule) and read instead of config by
	 * everything that times, resumes or finalizes THAT cycle, so a BLE
	 * schedule write mid-cycle (reed-interrupted session) cannot re-time
	 * it or truncate its record. Valid only while cycle_active. */
	struct fluxbot_config cycle_cfg;
	struct cycle_data current_cycle;
	uint16_t baseline_count;
	uint16_t burst_count;
	bool ble_connected;
	bool cycle_active;          /* measurement cycle in progress */
	bool config_loaded;  /* a storage_load_config() returned 0/-ENOENT this session; gates every config save */
	int64_t cycle_start_uptime; /* k_uptime_get() at cycle start */
	/* k_uptime_get() when the lid finished closing; burst samples are
	 * timed from it. 0 = this cycle's burst has not started. */
	int64_t burst_start_uptime;
	uint32_t last_saved_slot_start; /* blocks immediate-start re-entry */
	/* k_uptime_get() at BLE-mode entry. ble_cleanup turns it into the
	 * session's start on the RTC as read at cleanup, so a time sync during
	 * the session cannot move which slots count as opened inside it. */
	int64_t ble_entry_uptime;
	/* k_uptime_get() / 1000 when a data file was last started on request
	 * (0x002E); 0 = never. Set on the storage thread, so a 32-bit atomic. */
	atomic_t new_file_uptime_s;
} app;

/*
 * Event system — used for inter-thread communication during
 * burst/BLE phases and for timeout-based idle wait.
 */
K_EVENT_DEFINE(app_events);

/* Last config that passed both per-field and cross-field validation.
 * Restored when a BLE write produces an invalid combination. */
static struct fluxbot_config config_last_good;

/* Set when cycle start finds invalid invariants (corrupt SD config that
 * slipped past boot validation). Skips cycles but keeps BLE reachable;
 * cleared by the next successful config write. */
static bool config_schedule_invalid;

void main_post_event(uint32_t events)
{
	k_event_post(&app_events, events);
}

/*
 * BLE/config callbacks needed during BLE mode
 */

void main_on_ble_connect(void)
{
	app.ble_connected = true;
	k_event_post(&app_events, EVENT_BLE_CONNECTED);
}

void main_on_ble_disconnect(void)
{
	app.ble_connected = false;
	k_event_post(&app_events, EVENT_BLE_DISCONNECTED);
}

void main_on_save_complete(int result)
{
	k_event_post(&app_events, EVENT_SAVE_COMPLETE);
}

int main_on_config_changed(void)
{
	LOG_INF("Config changed via BLE, validating and persisting");
	if (!app.config_loaded) {
		LOG_WRN("Config write rejected: config never loaded from SD, saves disabled");
		app.config = config_last_good;
		servo_load_config(&app.config);
		ble_service_set_passkey((uint32_t)atoi(app.config.ble_passkey));
		return -EROFS;
	}
	if (storage_card_swapped()) {
		LOG_WRN("Config write rejected: card swapped, reload pending");
		app.config = config_last_good;
		servo_load_config(&app.config);
		ble_service_set_passkey((uint32_t)atoi(app.config.ble_passkey));
		return -ESTALE;
	}
	config_validate(&app.config);
	if (!config_validate_invariants(&app.config)) {
		LOG_WRN("Config write rejected: cross-field invariants failed, restoring previous config");
		app.config = config_last_good;
		servo_load_config(&app.config);
		ble_service_set_passkey((uint32_t)atoi(app.config.ble_passkey));
		return -EINVAL;
	}
	/* Persist before adopting: a value the card did not take would live only
	 * in RAM and revert at the next reset, so the write fails instead and RAM
	 * goes back to the last config which is also on the card. */
	int sret = storage_save_config(&app.config);
	if (sret != 0) {
		LOG_ERR("Config write rejected: SD save failed (%d), restoring previous config",
			sret);
		app.config = config_last_good;
		servo_load_config(&app.config);
		ble_service_set_passkey((uint32_t)atoi(app.config.ble_passkey));
		/* -ESTALE: the storage thread found a swapped card at the save. */
		return (sret == -ESTALE) ? -ESTALE : -EIO;
	}
	config_last_good = app.config;
	/* Before the write returns, so an app which reads 0x002A straight after
	 * a confirmed write sees the new marker. */
	note_settings_marker();
	if (app.cycle_active) {
		LOG_INF("Config changed mid-cycle: running cycle keeps its schedule, "
			"new schedule applies from the next cycle");
	}
	config_schedule_invalid = false;
	servo_load_config(&app.config);
	return 0;
}

struct fluxbot_config *main_get_config(void)
{
	return &app.config;
}

/* Write one field of the unit's own chamber geometry (NVS flux/unit), from
 * 0x001A/0x001B or the bench shell. field is UNIT_GEOM_VOLUME or
 * UNIT_GEOM_AREA. A value outside the config range is rejected (-EINVAL),
 * never clamped, so the app never confirms a number the unit changed. The
 * write lands in flash even whilst config saves are refused on defaults,
 * but the marker is recorded only for a config from the card, before this
 * returns, as for a config write. -EIO when the flash write fails. */
int main_set_unit_geometry(uint8_t field, uint16_t value)
{
	uint16_t lo, hi;

	if (field == UNIT_GEOM_VOLUME) {
		lo = CONFIG_MIN_CHAMBER_VOLUME_ML;
		hi = CONFIG_MAX_CHAMBER_VOLUME_ML;
	} else if (field == UNIT_GEOM_AREA) {
		lo = CONFIG_MIN_CHAMBER_AREA_CM2;
		hi = CONFIG_MAX_CHAMBER_AREA_CM2;
	} else {
		return -EINVAL;
	}
	if (value < lo || value > hi) {
		LOG_WRN("Chamber %s %u rejected: outside %u-%u",
			field == UNIT_GEOM_VOLUME ? "volume" : "area", value, lo, hi);
		return -EINVAL;
	}
	if (unit_geometry_set(field, value) != 0) {
		return -EIO;
	}
	note_settings_marker();
	return 0;
}

bool main_config_loaded(void)
{
	return app.config_loaded;
}

/* True while this BLE session holds an interrupted scheduled cycle, which
 * would be resumed or saved after it. Read on the BT RX thread. */
bool main_cycle_interrupted(void)
{
	return app.cycle_active;
}

/* EVENT_CYCLE_END's answer: result written by main before the give. */
K_SEM_DEFINE(cycle_end_sem, 0, 1);
static int cycle_end_result;

/*
 * Have main save the interrupted cycle as incomplete now instead of resuming
 * it after the session (New Data File 0x002E). Called on the BT RX thread;
 * main does the work in the connected loop, because it owns the cycle and
 * would otherwise save it a second time if the link dropped meanwhile.
 *
 * On 0 the save is queued to the storage thread, so a storage op queued
 * after this call finds the cycle in the current data file (or in the RAM
 * ring). Also 0 when no cycle was interrupted. -EBUSY when main has already
 * left BLE mode, -ETIMEDOUT when it did not answer in time.
 */
int main_end_interrupted_cycle(int32_t timeout_ms)
{
	if (app.state != STATE_BLE_MODE) {
		return -EBUSY;
	}
	if (!app.cycle_active) {
		return 0;
	}
	k_sem_reset(&cycle_end_sem);
	main_post_event(EVENT_CYCLE_END);
	if (k_sem_take(&cycle_end_sem, K_MSEC(timeout_ms)) != 0) {
		k_event_clear(&app_events, EVENT_CYCLE_END);
		return -ETIMEDOUT;
	}
	return cycle_end_result;
}

/* The storage thread saved config.txt with last_collected 0 for a new data
 * file: match it in RAM, also in the copy a rejected write restores. */
void main_on_last_collected_reset(void)
{
	app.config.last_collected = 0;
	config_last_good.last_collected = 0;
}

/* A data file was started on request (storage thread). Slots which opened
 * before it get no gap record in it (ble_session_start). */
void main_on_new_data_file(void)
{
	atomic_set(&app.new_file_uptime_s, (atomic_val_t)(k_uptime_get() / 1000));
}

/*
 * Init sequence for boot.
 */

static int init_fresh(void)
{
	power_init();

	/* With the lid closed at a cold boot there is no lid-open reading
	 * yet, so this reads 0 ("unknown") and the gate does not fire; the
	 * mid-baseline median check covers a critical pack once the lid opens. */
	uint16_t batt = power_get_battery_mv_reported();
	if (power_battery_present(batt) && batt < BATTERY_CRITICAL_MV) {
		LOG_ERR("Battery critical: %d mV", batt);
#if IS_ENABLED(CONFIG_USE_SEGGER_RTT)
		/* Bench/debug builds only: the battery ADC shares D3 with the hall
		 * sensor and reads garbage off-lid, so critical-battery would abort
		 * boot on the bench. RTT builds never ship, so skip the shutdown. */
		LOG_WRN("BENCH-DIAG: ignoring battery-critical, continuing boot");
#else
		return -ENOENT;
#endif
	}

	rtc_init();
	/* Before the first data file open: storage checks the data-file marker
	 * and settings_load() in ble_service_init() comes later. */
	alarm_init();
	storage_init();
	int lrc = storage_load_config();
	app.config_loaded = (lrc == 0 || lrc == -ENOENT);
	if (!app.config_loaded) {
		/* A mount failure never reached config_load(), so app.config is
		 * still the zeroed static; a read failure already reset it. */
		config_set_defaults(&app.config);
		LOG_ERR("Config not loaded (%d): running on RAM defaults, "
			"config saves disabled until a load succeeds", lrc);
	}
	int irc = storage_build_index();
	if (irc) {
		LOG_ERR("Cycle index not built (%d): downloads unavailable "
			"until the IDLE retry succeeds", irc);
	}
	power_setup_wake_sources();

	/* Boot self-test: probe each sensor independently and report. Never
	 * fatal — a missing sensor only degrades its own channel. This is also
	 * the device's first sensor init; per-cycle sensors_init_minimal() calls
	 * become cheap idempotent re-checks. */
	sensors_init_minimal();
	LOG_INF("Boot self-test: RTC %s | BME280 %s | CO2(%s) %s",
		rtc_present()            ? "ok" : "MISSING",
		sensors_bme280_present() ? "ok" : "MISSING",
		co2_sensor_name(),
		sensors_co2_present()    ? "ok" : "MISSING");
	return 0;
}

/*
 * Shutdown helper — critical battery protection and the app's Power Off
 * (0x002D, from ble_cleanup). Flushes data, closes lid, enters System OFF.
 * Does not return.
 */
/*
 * Stamp the cycle's battery_mv with the lid-open battery ring median (used
 * for telemetry and the STATUS_LOW_BATTERY warning). Every save of a cycle
 * which took real samples calls this, interrupted or not; an empty ring
 * (cold boot, no lid-open read yet) leaves 0, which means "unknown". The
 * synthetic all-gap record for a slot slept through is not stamped.
 */
static void stamp_cycle_battery(void)
{
	app.current_cycle.battery_mv = power_battery_ring_median();
	if (power_battery_present(app.current_cycle.battery_mv) &&
	    app.current_cycle.battery_mv < BATTERY_WARNING_MV) {
		app.current_cycle.status_flags |= STATUS_LOW_BATTERY;
	}
}

static void shutdown(void)
{
	LOG_WRN("=== SHUTDOWN ===");

	/* Save any in-progress cycle as incomplete. app.state is already
	 * STATE_SHUTDOWN here, so test cycle_active (set at cycle start,
	 * cleared after a successful save) instead of the state. */
	if (app.cycle_active) {
		cycle_finalize_with_gap_markers(&app.current_cycle, &app.cycle_cfg,
						SAMPLE_FLAG_RESET_GAP);
		stamp_cycle_battery();
		app.current_cycle.status_flags |= STATUS_INCOMPLETE;
		if (storage_is_compromised()) {
			app.current_cycle.status_flags |= STATUS_SD_ERROR;
		}
		/* clear-before / clear-after: see save_current_cycle() */
		k_event_clear(&app_events, EVENT_SAVE_COMPLETE);
		if (storage_queue_write(&app.current_cycle) == 0) {
			k_event_wait(&app_events, EVENT_SAVE_COMPLETE, false,
				     K_SECONDS(30));
			k_event_clear(&app_events, EVENT_SAVE_COMPLETE);
		} else {
			LOG_ERR("Shutdown cycle save not queued — data lost");
		}
		ble_service_set_last_cycle_status(app.current_cycle.status_flags, app.current_cycle.ext_flags);
		app.cycle_active = false;
	}

	storage_flush();
	power_5v_enable(true);
	k_sleep(K_MSEC(10));
	servo_close_lid();
	power_5v_enable(false);
	sensors_shutdown();
	storage_shutdown();
	power_system_off();
}

/*
 * Save the current cycle to SD and wait for completion.
 * Used by handle_save() and the BLE resume logic.
 * Resets cycle_active flag on completion.
 */
static void save_current_cycle(void)
{
	LOG_INF("Saving cycle (baseline=%d, burst=%d, status=0x%02x)",
		app.current_cycle.baseline_count,
		app.current_cycle.burst_count,
		app.current_cycle.status_flags);

	int64_t save_start = k_uptime_get();
	/* Clear any stale completion BEFORE queueing so a previous save's
	 * leftover event can't satisfy this wait. reset=false so unrelated
	 * pending events (reed press, disconnect) survive the wait. */
	k_event_clear(&app_events, EVENT_SAVE_COMPLETE);
	if (storage_queue_write(&app.current_cycle) != 0) {
		/* Queue full or serialize failure — reported synchronously
		 * now. Nothing will post SAVE_COMPLETE; don't wait for it. */
		LOG_ERR("Cycle save not queued — data lost");
		app.current_cycle.status_flags |= STATUS_SD_ERROR;
	} else {
		uint32_t events = k_event_wait(&app_events,
						EVENT_SAVE_COMPLETE,
						false, K_SECONDS(30));
		k_event_clear(&app_events, EVENT_SAVE_COMPLETE);

		if (!(events & EVENT_SAVE_COMPLETE)) {
			LOG_ERR("Cycle save timeout — buffered in storage ring buffer");
			app.current_cycle.status_flags |= STATUS_SD_ERROR;
		} else {
			LOG_INF("Cycle saved in %lld ms", k_uptime_get() - save_start);
		}
	}

	/* Surface sticky storage compromise via the same SD_ERROR bit so the
	 * app sees it on the existing Last Cycle Status characteristic. */
	if (storage_is_compromised()) {
		app.current_cycle.status_flags |= STATUS_SD_ERROR;
	}

	ble_service_set_last_cycle_status(app.current_cycle.status_flags, app.current_cycle.ext_flags);
	app.last_saved_slot_start = app.current_cycle.start_timestamp;
	app.cycle_active = false;
}

/*
 * Main's half of main_end_interrupted_cycle(): finalize the interrupted
 * cycle as incomplete, with BLE-gap markers for the samples it did not take,
 * and queue the save. Does not wait for the card: the waiter's own storage
 * op runs after this one. The EVENT_SAVE_COMPLETE it leaves behind is
 * cleared before the next save is queued (see save_current_cycle()).
 */
static void end_interrupted_cycle(void)
{
	cycle_end_result = 0;
	if (app.cycle_active) {
		LOG_INF("New data file: saving the interrupted cycle %u as incomplete",
			app.current_cycle.start_timestamp);
		cycle_finalize_with_gap_markers(&app.current_cycle, &app.cycle_cfg,
						SAMPLE_FLAG_BLE_GAP);
		stamp_cycle_battery();
		if (storage_is_compromised()) {
			app.current_cycle.status_flags |= STATUS_SD_ERROR;
		}
		cycle_end_result = storage_queue_write(&app.current_cycle);
		if (cycle_end_result != 0) {
			/* Already counted in the alarm as a lost cycle. */
			LOG_ERR("New data file: interrupted cycle not queued (%d)",
				cycle_end_result);
			app.current_cycle.status_flags |= STATUS_SD_ERROR;
		}
		ble_service_set_last_cycle_status(app.current_cycle.status_flags,
						  app.current_cycle.ext_flags);
		app.last_saved_slot_start = app.current_cycle.start_timestamp;
		app.cycle_active = false;
	}
	k_sem_give(&cycle_end_sem);
}

/* Forward declaration — defined before handle_ble_mode() */
static uint32_t calculate_cycle_slot_start(int64_t now_ts);

/* Baseline must start lid-open: covers normal entry, immediate-start,
 * and BLE-resume into a window (reed-during-burst leaves the lid closed
 * through the whole BLE session). Reads the live hall sensor and flags
 * the cycle if the open fails. */
static void ensure_lid_open_for_sampling(void)
{
	if (power_hall_sensor_closed()) {
		LOG_WRN("Baseline entry: lid unexpectedly closed, opening");
		if (servo_lid_open() != 0) {
			app.current_cycle.status_flags |= STATUS_LID_OPEN_FAILED;
			LOG_ERR("Baseline lid recovery failed");
		}
	}
}

typedef enum {
	CYCLE_START_OK_BASELINE,
	CYCLE_START_NO_SLOT,
	CYCLE_START_DUPLICATE_SLOT,
	CYCLE_START_PAST_BASELINE,
} cycle_start_result_t;

/* New cycle: freeze the schedule and derive the loop bounds from the frozen
 * copy. A config write during this cycle lands in app.config and is
 * persisted at once, but only the next snapshot picks it up. */
static void snapshot_cycle_schedule(void)
{
	app.cycle_cfg = app.config;
	app.baseline_count = app.cycle_cfg.baseline_duration_min * 60
			   / app.cycle_cfg.baseline_interval_sec;
	app.burst_count = app.cycle_cfg.burst_duration_min * 60
			/ app.cycle_cfg.burst_interval_sec;
	LOG_INF("Schedule snapshot: baseline %u x %us, burst %u x %us",
		app.baseline_count, app.cycle_cfg.baseline_interval_sec,
		app.burst_count, app.cycle_cfg.burst_interval_sec);
}

/* Set up an in-progress cycle from now's slot. Guards against duplicate save
 * (v0.15.5). On OK_BASELINE, app is fully configured for STATE_BASELINE entry. */
static cycle_start_result_t try_start_cycle_in_progress(int64_t now,
							uint8_t gap_flag)
{
	/* Same backstop as handle_baseline: never derive counts (divisions
	 * below) or enter BASELINE from an invariant-breaking config. */
	if (!config_validate_invariants(&app.config)) {
		LOG_ERR("Config invalid at in-progress start — skipping slot");
		config_schedule_invalid = true;
		return CYCLE_START_NO_SLOT;
	}

	uint32_t slot = calculate_cycle_slot_start(now);
	if (slot == 0) {
		return CYCLE_START_NO_SLOT;
	}
	if (slot == app.last_saved_slot_start) {
		return CYCLE_START_DUPLICATE_SLOT;
	}

	uint32_t elapsed = (uint32_t)(now - (int64_t)slot);
	if (cycle_classify_position((int64_t)elapsed, &app.config)
	    != CYCLE_POS_IN_BASELINE) {
		return CYCLE_START_PAST_BASELINE;
	}

	snapshot_cycle_schedule();

	cycle_setup_baseline_in_progress(&app.current_cycle, slot, elapsed,
					 &app.cycle_cfg, gap_flag);
	mark_cycle_start_for_settings();

	app.cycle_active = true;
	app.burst_start_uptime = 0;
	if (!rtc_time_valid()) {
		app.current_cycle.status_flags |= STATUS_RTC_SYNC_NEEDED;
	}
	app.cycle_start_uptime = k_uptime_get() - ((int64_t)elapsed * 1000);

	sensors_init_minimal();
	ensure_lid_open_for_sampling();
	app.state = STATE_BASELINE;
	return CYCLE_START_OK_BASELINE;
}

/*
 * State handlers
 */

/*
 * Retry whichever boot load is still missing. Runs at IDLE entry only: no
 * cycle is active there, so a late-loaded schedule can never change a
 * running cycle. Both calls are complete storage-thread sessions
 * (mount → op → unmount) bounded by storage_wait_seq (10 s / 30 s), so the
 * SD is never held across the IDLE wait and the watchdog (≥ 360 s budget)
 * is fed around each. Index first: config_validate() clamps last_collected
 * to the on-disk count, which is only real once the index is built.
 */
static void retry_boot_loads(void)
{
	if (app.cycle_active) {
		return;
	}
	/* A link left up after the connected loop's grace exit can still
	 * deliver config writes on the BT RX thread; don't load into
	 * app.config alongside them. The next IDLE entry retries. */
	if (ble_service_is_connected()) {
		LOG_WRN("IDLE: link still up, skipping the boot-load retry");
		return;
	}
	if (!storage_index_built()) {
		LOG_INF("IDLE: retrying cycle index build");
		power_feed_watchdog();
		int irc = storage_build_index();
		power_feed_watchdog();
		if (irc == 0) {
			LOG_INF("Cycle index built after IDLE retry");
		} else {
			LOG_WRN("IDLE: cycle index retry failed (%d)", irc);
		}
	}
	if (!app.config_loaded) {
		LOG_INF("IDLE: retrying config load");
		power_feed_watchdog();
		int lrc = storage_load_config();
		power_feed_watchdog();
		if (lrc == 0 || lrc == -ENOENT) {
			app.config_loaded = true;
			apply_config_after_load();
			ble_service_apply_config(&app.config);
			LOG_INF("Config loaded after IDLE retry: saves enabled");
		} else {
			/* config_load() resets app.config to defaults before it
			 * fails; a mount failure never reaches it. Either way the
			 * device keeps running on defaults. */
			config_set_defaults(&app.config);
			config_last_good = app.config;
			LOG_WRN("IDLE: config load retry failed (%d), still on RAM defaults", lrc);
		}
	}
}

/*
 * A card swapped while powered (storage_card_swapped()): adopt the new
 * card as a boot would, i.e. rebuild the index from its data file, load
 * its config.txt through the normal validate path and re-apply the passkey
 * and GAP name, then drain the RAM ring onto it (those cycles were measured
 * by this unit and belong after the new card's last cycle). Runs on the
 * main thread at IDLE entry and at BLE-mode entry before advertising, so a
 * connect after a swap sees the new card's settings. Waits while a cycle
 * is active or a link is up; config saves and downloads get ATT 0x81 until
 * then.
 */
static void reload_after_card_swap(void)
{
	if (!storage_card_swapped() || app.cycle_active ||
	    ble_service_is_connected()) {
		return;
	}
	LOG_WRN("Card swapped: rebuilding the cycle index and reloading config");
	power_feed_watchdog();
	int irc = storage_adopt_swapped_card();
	power_feed_watchdog();
	if (irc != 0) {
		/* The index stays unbuilt; retry_boot_loads() retries it at
		 * the next IDLE entry, as after a boot scan failure. */
		LOG_WRN("Card swap: index build failed (%d)", irc);
	}
	app.config_loaded = false;
	retry_boot_loads();
	power_feed_watchdog();
	if (storage_flush() != 0) {
		LOG_WRN("Card swap: RAM ring not fully drained, kept for the next save");
	}
	power_feed_watchdog();
	LOG_INF("Card swap reload done: %u cycles on the new card",
		storage_get_cycle_count());
}

static void handle_idle(void)
{
	/* Re-sync RTC offset at each cycle boundary */
	rtc_sync_internal_time();

	retry_boot_loads();

	/* Confirm fluxbot.dat is still there and has a valid header. Sets
	 * storage_compromised on any failure; that flag is OR'd into the
	 * next cycle's status_flags so the app sees STATUS_SD_ERROR. */
	storage_verify_presence();
	reload_after_card_swap();

	/* Reed-during-burst enters BLE mode with the chamber sealed, and
	 * the resume paths land back here without reopening it. IDLE's
	 * invariant is lid open: a sealed chamber accumulates CO2 into the
	 * next baseline and blocks battery reads (D3 shared with hall).
	 * Deliberately NOT ensure_lid_open_for_sampling(): there is no active
	 * cycle at IDLE, so no STATUS_LID_OPEN_FAILED to stamp — that helper
	 * would flag a stale app.current_cycle. Keep this inline. */
	if (power_hall_sensor_closed()) {
		LOG_WRN("IDLE entry with lid closed — opening");
		if (servo_lid_open() != 0) {
			LOG_ERR("IDLE lid recovery failed");
		}
	}

	/* Compute clock-aligned wait */
	int64_t now_ts = rtc_get_timestamp();
	uint32_t now_min = (uint32_t)((now_ts / 60) % 1440);
	uint32_t interval = app.config.wake_interval_min;
	uint32_t offset = app.config.cycle_offset_min;

	/* Work in minutes since the day's offset point, where slots fall on
	 * multiples of the interval (config_validate() keeps 1440 a multiple
	 * of it). adjusted already carries the midnight wrap, so the wait is
	 * the distance to the next multiple and needs no second wrap: adding
	 * one made IDLE wait a day too long whenever it was entered between
	 * midnight UTC and the offset minute. */
	uint32_t adjusted = (now_min >= offset)
			  ? (now_min - offset)
			  : (now_min + 1440 - offset);
	uint32_t next_adjusted = (adjusted / interval + 1) * interval;
	uint32_t wait_min = next_adjusted - adjusted;
	uint32_t next_slot = (next_adjusted + offset) % 1440;

	uint32_t now_sec = (uint32_t)(now_ts % 60);
	uint32_t wait_sec_total = wait_min * 60 - now_sec;
	LOG_INF("IDLE: next cycle in %d min %d sec (now_min=%d, slot=%d)",
		wait_sec_total / 60, wait_sec_total % 60, now_min, next_slot);

	/* Immediate start: try to enter the current cycle's baseline window.
	 * Duplicate-slot guard (v0.15.5) lives in try_start_cycle_in_progress. */
	if (app.config.start_mode == 1 && !config_schedule_invalid) {
		switch (try_start_cycle_in_progress(now_ts, SAMPLE_FLAG_RESET_GAP)) {
		case CYCLE_START_OK_BASELINE:
			LOG_INF("Immediate start: slot %u, backfill 0-%d",
				app.current_cycle.start_timestamp,
				app.current_cycle.baseline_count);
			return;
		case CYCLE_START_DUPLICATE_SLOT:
			LOG_INF("IDLE: slot %u already saved, waiting for next slot",
				app.last_saved_slot_start);
			break;
		case CYCLE_START_NO_SLOT:
		case CYCLE_START_PAST_BASELINE:
			break;  /* fall through to k_event_wait */
		}
	}

	/* Wait for cycle time or reed switch. wait_sec_total carries the
	 * sub-minute correction — K_MINUTES(wait_min) started cycles
	 * 0-59 s late and off the slot grid.
	 *
	 * Slice the wait so the watchdog gets fed at least every 60 s: the
	 * WDT budget is fixed at boot from wake_interval_min and cannot be
	 * resized, so a wake_interval raised over BLE makes the next IDLE
	 * wait outrun the budget and reset mid-wait. remain is recomputed
	 * from the RTC each slice (not slice-counting) so the slot stays
	 * clock-aligned across LFXO drift. reset=false is preserved: a reed
	 * event posted mid-slice ends that slice's k_event_wait at once, so
	 * the reed switch still ends the wait immediately. Feed before the
	 * wait (unlike the connected loop, which feeds after) so IDLE entry
	 * can't inherit a stale feed from the prior cycle's work. */
	uint32_t events = 0;
	int64_t deadline = rtc_get_timestamp() + wait_sec_total;
	while (events == 0) {
		int64_t remain = deadline - rtc_get_timestamp();
		if (remain <= 0) {
			break;  /* slot reached */
		}
		power_feed_watchdog();
		events = k_event_wait(&app_events,
				      EVENT_REED_SWITCH,
				      false, K_SECONDS(MIN(remain, WDT_FEED_SLICE_SEC)));
	}

	/* Feed once more entering the cycle work. */
	power_feed_watchdog();

	LOG_INF("IDLE: woke (events=0x%08x)", events);

	if (events & EVENT_REED_SWITCH) {
		k_event_clear(&app_events, EVENT_REED_SWITCH);
		LOG_INF("Wake: reed switch -> BLE mode");
		app.state = STATE_BLE_MODE;
	} else {
		/* Timeout — time for next cycle */
		LOG_INF("Wake: cycle timer");
		app.state = STATE_BASELINE;
	}
}

/*
 * Wait until the given uptime (ms) or until the reed switch fires, feeding
 * the watchdog at least every WDT_FEED_SLICE_SEC. Used by the baseline and
 * burst inter-sample waits: the WDT budget is fixed at boot, so a longer
 * sample interval written over BLE must not outrun it. remain is recomputed
 * from uptime each slice. reset=false is preserved; a reed event posted
 * mid-slice ends that slice's wait at once. Returns the events seen (0 on
 * deadline reached).
 */
static uint32_t wait_until_uptime_or_reed(int64_t deadline_ms)
{
	uint32_t events = 0;

	while (events == 0) {
		int64_t remain = deadline_ms - k_uptime_get();
		if (remain <= 0) {
			break;
		}
		power_feed_watchdog();
		events = k_event_wait(&app_events,
				      EVENT_REED_SWITCH,
				      false,
				      K_MSEC(MIN(remain, WDT_FEED_SLICE_SEC * 1000LL)));
	}
	return events;
}

static void handle_baseline(void)
{
	static uint16_t baseline_lid_mismatch;

	/* First entry: initialize cycle and sensors */
	if (!app.cycle_active) {
		/* Validate config BEFORE deriving counts (the divisions below
		 * need nonzero intervals; invariants also enforce interval
		 * minimums, so the old zero-interval check is subsumed).
		 * Invalid config skips the cycle but keeps the device in
		 * IDLE — BLE-reachable and reed-wakeable — instead of
		 * System OFF. */
		if (!config_validate_invariants(&app.config)) {
			LOG_ERR("Config invalid at cycle start — skipping cycle, staying in IDLE");
			config_schedule_invalid = true;
			app.state = STATE_IDLE;
			return;
		}

		config_schedule_invalid = false;

		/* Freeze the schedule and derive sample counts */
		snapshot_cycle_schedule();

		LOG_INF("=== Baseline: %d samples @ %ds ===",
			app.baseline_count, app.cycle_cfg.baseline_interval_sec);

		/* Initialize cycle */
		cycle_init(&app.current_cycle);
		app.current_cycle.start_timestamp = (uint32_t)rtc_get_timestamp();
		mark_cycle_start_for_settings();
		app.cycle_start_uptime = k_uptime_get();
		app.burst_start_uptime = 0;
		app.cycle_active = true;
		if (!rtc_time_valid()) {
			app.current_cycle.status_flags |= STATUS_RTC_SYNC_NEEDED;
			LOG_WRN("RTC time invalid — cycle flagged for sync");
		}

		/* Initialize sensors */
		sensors_init_minimal();

		/* Verify lid is open before sampling ambient */
		ensure_lid_open_for_sampling();
		baseline_lid_mismatch = 0;
	}

	/* Calculate time until next sample */
	uint32_t next_sample_sec = (uint32_t)app.current_cycle.baseline_count
				 * app.cycle_cfg.baseline_interval_sec;
	int64_t next_sample_time = app.cycle_start_uptime + (next_sample_sec * 1000LL);
	int64_t remain = next_sample_time - k_uptime_get();

	/* Wait for sample time or reed switch */
	if (remain > 0) {
		uint32_t events = wait_until_uptime_or_reed(next_sample_time);

		if (events & EVENT_REED_SWITCH) {
			k_event_clear(&app_events, EVENT_REED_SWITCH);
			LOG_INF("Reed switch during baseline (sample %d/%d)",
				app.current_cycle.baseline_count, app.baseline_count);
			sensors_shutdown();
			app.state = STATE_BLE_MODE;
			return;
		}
		/* Timeout — time to take a sample */
	}

	/* Take one sample. Guard the array write as defense-in-depth: a resume
	 * that derived a baseline index at the array bound would otherwise
	 * OOB-write the cycle struct. Drop the sample rather than corrupt it. */
	if (app.current_cycle.baseline_count >= MAX_BASELINE_SAMPLES) {
		LOG_WRN("Baseline sample %u exceeds MAX_BASELINE_SAMPLES (%d) — dropping",
			app.current_cycle.baseline_count, MAX_BASELINE_SAMPLES);
	} else {
		/* Take one sample */
		{
			int64_t t0 = k_uptime_get();
			sensors_take_single_sample(
				&app.current_cycle.baseline_samples[app.current_cycle.baseline_count],
				app.cycle_cfg.baseline_interval_sec);
			LOG_INF("Baseline [%d/%d] %lld ms",
				app.current_cycle.baseline_count + 1, app.baseline_count,
				k_uptime_get() - t0);
		}

		/* Check lid state — baseline expects OPEN */
		if (power_hall_sensor_closed()) {
			app.current_cycle.baseline_samples[
				app.current_cycle.baseline_count].flags |=
				SAMPLE_FLAG_LID_UNEXPECTED;
			baseline_lid_mismatch++;
			if (baseline_lid_mismatch >= LID_DRIFT_CONSECUTIVE_BASELINE) {
				app.current_cycle.ext_flags |= CYCLE_EXT_FLAG_LID_DRIFTED;
			}
		} else {
			baseline_lid_mismatch = 0;
			/* Lid confirmed open — battery ADC read is valid.
			 * Push into median ring and trip shutdown early if the
			 * filtered voltage has crossed the critical threshold.
			 */
			power_battery_ring_push(sensors_last_battery_mv());
			if (power_battery_ring_count() >= 3) {
				uint16_t med = power_battery_ring_median();
				if (power_battery_present(med) && med < BATTERY_CRITICAL_MV) {
					LOG_WRN("Critical battery mid-baseline: median=%u mV",
						med);
					app.current_cycle.baseline_count++;
					app.state = STATE_SHUTDOWN;
					return;
				}
			}
		}

		app.current_cycle.baseline_count++;
	}
	power_feed_watchdog();

	if (app.current_cycle.baseline_count >= app.baseline_count) {
		LOG_INF("Baseline complete (%d samples)",
			app.current_cycle.baseline_count);

		/* Close lid */
		if (servo_lid_close() != 0) {
			app.current_cycle.status_flags |= STATUS_LID_CLOSE_FAILED;
			app.current_cycle.status_flags |= STATUS_INCOMPLETE;
			app.state = STATE_SAVE;
			return;
		}

		/* The burst starts when the lid has finished closing: sample 0
		 * is taken at once, with no settling interval. */
		app.burst_start_uptime = k_uptime_get();
		app.state = STATE_BURST;
	}
	/* Otherwise: stay in STATE_BASELINE, main loop calls us again */
}

static void handle_burst(void)
{
	static uint16_t burst_lid_mismatch;

	if (app.current_cycle.burst_count == 0) {
		LOG_INF("=== Burst: %d samples @ %ds ===",
			app.burst_count, app.cycle_cfg.burst_interval_sec);
		burst_lid_mismatch = 0;
	}

	/* Calculate time until next burst sample. Burst timing is relative
	 * to the moment the lid finished closing (handle_baseline sets
	 * burst_start_uptime), so sample 0 is due at once and sample k
	 * k x burst_interval later. */
	uint32_t burst_sample_sec = (uint32_t)app.current_cycle.burst_count
				  * app.cycle_cfg.burst_interval_sec;
	int64_t next_sample_time = app.burst_start_uptime
				 + (burst_sample_sec * 1000LL);
	int64_t remain = next_sample_time - k_uptime_get();

	/* Wait for sample time or reed switch */
	if (remain > 0) {
		uint32_t events = wait_until_uptime_or_reed(next_sample_time);

		if (events & EVENT_REED_SWITCH) {
			k_event_clear(&app_events, EVENT_REED_SWITCH);
			LOG_INF("Reed switch during burst (sample %d/%d)",
				app.current_cycle.burst_count, app.burst_count);
			sensors_shutdown();
			app.state = STATE_BLE_MODE;
			return;
		}
	}

	/* Take one sample */
	{
		int64_t t0 = k_uptime_get();
		sensors_take_single_sample(
			&app.current_cycle.burst_samples[app.current_cycle.burst_count],
			app.cycle_cfg.burst_interval_sec);
		LOG_INF("Burst [%d/%d] %lld ms",
			app.current_cycle.burst_count + 1, app.burst_count,
			k_uptime_get() - t0);
	}

	/* Check lid state — burst expects CLOSED */
	if (!power_hall_sensor_closed()) {
		app.current_cycle.burst_samples[
			app.current_cycle.burst_count].flags |=
			SAMPLE_FLAG_LID_UNEXPECTED;
		burst_lid_mismatch++;
		if (burst_lid_mismatch >= LID_DRIFT_CONSECUTIVE_BURST) {
			app.current_cycle.ext_flags |= CYCLE_EXT_FLAG_LID_DRIFTED;
		}
	} else {
		burst_lid_mismatch = 0;
	}

	app.current_cycle.burst_count++;
	power_feed_watchdog();

	/* Check if burst phase is complete */
	if (app.current_cycle.burst_count >= app.burst_count) {
		LOG_INF("Burst complete (%d samples)",
			app.current_cycle.burst_count);

		/* Open lid */
		if (servo_lid_open() != 0) {
			app.current_cycle.status_flags |= STATUS_LID_OPEN_FAILED;
		}

		app.state = STATE_SAVE;
	}
	/* Otherwise: stay in STATE_BURST, main loop calls us again */
}

static void handle_save(void)
{
	stamp_cycle_battery();
	save_current_cycle();
	sensors_shutdown();

	app.state = STATE_IDLE;
}

/*
 * Calculate clock-aligned cycle start timestamp for a given wall-clock time.
 * Returns the Unix timestamp of the cycle slot that contains `now_ts`,
 * or 0 if `now_ts` falls in the IDLE gap between cycles.
 */
static uint32_t calculate_cycle_slot_start(int64_t now_ts)
{
	uint32_t now_min = (uint32_t)((now_ts / 60) % 1440);
	uint32_t interval = app.config.wake_interval_min;
	uint32_t offset = app.config.cycle_offset_min;

	uint32_t adjusted = (now_min >= offset)
			  ? (now_min - offset)
			  : (now_min + 1440 - offset);
	uint32_t slot_start_min = ((adjusted / interval) * interval + offset) % 1440;

	/* Check if we're within the cycle window (baseline + burst) */
	uint32_t min_into_slot = (now_min >= slot_start_min)
			       ? (now_min - slot_start_min)
			       : (now_min + 1440 - slot_start_min);
	uint32_t cycle_duration_min = app.config.baseline_duration_min
				    + app.config.burst_duration_min;

	if (min_into_slot >= cycle_duration_min) {
		return 0;  /* In IDLE gap */
	}

	/* Convert slot start back to Unix timestamp.
	 * If slot_start_min > now_min, the slot started yesterday. */
	int64_t slot_offset_sec = (int64_t)slot_start_min * 60;
	int64_t day_start = now_ts - (now_ts % 86400);
	if (slot_start_min > now_min) {
		day_start -= 86400;  /* Slot started yesterday */
	}
	return (uint32_t)(day_start + slot_offset_sec);
}

/*
 * Backfill missed baseline samples and re-enter STATE_BASELINE.
 * Called from resume_after_ble when the BLE-disconnect lands inside
 * the original cycle's baseline window.
 */
static void resume_in_baseline_window(int64_t elapsed)
{
	uint16_t expected = cycle_baseline_sample_index((uint32_t)elapsed,
							&app.cycle_cfg);
	if (expected < app.current_cycle.baseline_count) {
		expected = app.current_cycle.baseline_count;
	}

	LOG_INF("Resume Case 1: baseline, backfill %d-%d, resume from %d",
		app.current_cycle.baseline_count, expected, expected);

	cycle_backfill_gap_samples(app.current_cycle.baseline_samples,
				   app.current_cycle.baseline_count, expected,
				   app.current_cycle.start_timestamp,
				   app.cycle_cfg.baseline_interval_sec,
				   SAMPLE_FLAG_BLE_GAP);
	app.current_cycle.baseline_count = expected;

	/* Re-sync uptime reference for sample timing */
	app.cycle_start_uptime = k_uptime_get() - (elapsed * 1000);

	sensors_init_minimal();
	ensure_lid_open_for_sampling();
	app.state = STATE_BASELINE;
}

/*
 * Start of the BLE session on the RTC as read now: the session's length
 * comes from uptime, so a time sync during the session shifts the start
 * with the clock. 2 s of slack covers a reed press which beat IDLE's slot
 * deadline by under a second (that slot was not sampled).
 */
static int64_t ble_session_start(int64_t now)
{
	int64_t session_sec = (k_uptime_get() - app.ble_entry_uptime) / 1000;
	int64_t start = now - session_sec - 2;
	int64_t new_file_s = atomic_get(&app.new_file_uptime_s);

	/* A data file started during the session: slots which opened before it
	 * belong to the old deployment, so the session counts from the file. */
	if (new_file_s * 1000 > app.ble_entry_uptime) {
		start = MAX(start, now - (k_uptime_get() / 1000 - new_file_s));
	}
	return start;
}

/* First slot start at or after ts. Slots fall on whole minutes where
 * (minute - cycle_offset_min) is a multiple of wake_interval_min; with
 * 1440 a multiple of the interval (config invariant) that holds for the
 * absolute minute count as well as within the day, so the grid matches
 * calculate_cycle_slot_start(). */
static int64_t first_slot_at_or_after(int64_t ts)
{
	int64_t interval = app.config.wake_interval_min;
	int64_t m = (ts + 59) / 60;
	int64_t r = ((m - (int64_t)app.config.cycle_offset_min) % interval
		     + interval) % interval;

	if (r != 0) {
		m += interval - r;
	}
	return m * 60;
}

/*
 * Save an all-gap Incomplete record (BLE_GAP 0x08) for the slot starting at
 * `slot`, `elapsed` seconds past its start and past its baseline window:
 * setup backfills the baseline (the sample index clamps to the full count
 * past the window) and finalize fills the burst, so the slot isn't silently
 * absent from the data file. battery_mv stays 0 ("unknown"): no sample of
 * this synthetic record was taken, so stamp_cycle_battery() is not called.
 * The caller has checked the config invariants and the duplicate guard.
 */
static void save_all_gap_slot(uint32_t slot, uint32_t elapsed)
{
	snapshot_cycle_schedule();
	cycle_setup_baseline_in_progress(&app.current_cycle, slot, elapsed,
					 &app.cycle_cfg, SAMPLE_FLAG_BLE_GAP);
	mark_cycle_start_for_settings();
	app.cycle_active = true;
	app.burst_start_uptime = 0;
	if (!rtc_time_valid()) {
		app.current_cycle.status_flags |= STATUS_RTC_SYNC_NEEDED;
	}
	cycle_finalize_with_gap_markers(&app.current_cycle, &app.cycle_cfg,
					SAMPLE_FLAG_BLE_GAP);
	save_current_cycle();
	power_feed_watchdog();
}

/* At most one day of whole skipped slots is written after a session. */
#define SKIPPED_SLOT_SPAN_SEC 86400

/*
 * After a BLE session: give every slot which opened during it a record.
 * Slots whose whole window (baseline + burst) passed inside the session get
 * an all-gap record each, oldest first, so they take consecutive cycle
 * numbers after whatever was saved before. Then the slot holding `now`:
 * resume its baseline with BLE_GAP backfill if still inside the baseline
 * window, or save it all-gap if in its burst window; in the IDLE gap there
 * is nothing to do. A slot which opened before the session (a session
 * started in IDLE inside a window IDLE had passed over) is left to IDLE,
 * as before.
 *
 * Shared by finalize_past_window (session entered mid-cycle) and
 * ble_cleanup (session entered from IDLE). The caller has saved any
 * interrupted cycle first, so app.last_saved_slot_start is current; the
 * v0.15.5 duplicate-cycle guard depends on that ordering.
 */
static void resume_new_slots_after_ble(int64_t session_start, int64_t now)
{
	app.state = STATE_IDLE;

	if (!config_validate_invariants(&app.config)) {
		LOG_ERR("Config invalid after BLE session — no slot records");
		config_schedule_invalid = true;
		return;
	}

	uint32_t window = ((uint32_t)app.config.baseline_duration_min
			   + app.config.burst_duration_min) * 60;
	uint32_t baseline_window = (uint32_t)app.config.baseline_duration_min * 60;
	int64_t step = (int64_t)app.config.wake_interval_min * 60;
	int64_t from = session_start;

	if (now - from > SKIPPED_SLOT_SPAN_SEC) {
		LOG_WRN("BLE session over a day: slots before the last day left absent");
		from = now - SKIPPED_SLOT_SPAN_SEC;
	}

	for (int64_t s = first_slot_at_or_after(from); s + window <= now;
	     s += step) {
		if (s <= (int64_t)app.last_saved_slot_start) {
			continue;
		}
		LOG_INF("Resume: slot %u passed whole inside the session, saving all-gap record",
			(uint32_t)s);
		save_all_gap_slot((uint32_t)s, baseline_window);
	}

	uint32_t slot = calculate_cycle_slot_start(now);
	if (slot != 0 && (int64_t)slot < session_start) {
		LOG_INF("Resume: slot %u opened before the session, left to IDLE", slot);
		return;
	}

	switch (try_start_cycle_in_progress(now, SAMPLE_FLAG_BLE_GAP)) {
	case CYCLE_START_OK_BASELINE:
		LOG_INF("Resume: new cycle at slot %u, backfill 0-%d",
			app.current_cycle.start_timestamp,
			app.current_cycle.baseline_count);
		return;
	case CYCLE_START_NO_SLOT:
		LOG_INF("Resume: in IDLE gap between cycles");
		return;
	case CYCLE_START_DUPLICATE_SLOT:
		LOG_INF("Resume: slot %u already saved, waiting for next slot",
			app.last_saved_slot_start);
		return;
	case CYCLE_START_PAST_BASELINE:
		/* try_start_cycle_in_progress already verified
		 * slot != 0 and != last_saved_slot_start. */
		LOG_INF("Resume: new slot past baseline, saving all-gap record");
		save_all_gap_slot(slot, (uint32_t)(now - (int64_t)slot));
		app.state = STATE_IDLE;
		return;
	}
}

/*
 * Save the interrupted cycle, then give the slots which opened during the
 * session their records (resume_new_slots_after_ble).
 *
 * Called from resume_after_ble when the BLE-disconnect lands past the
 * original cycle's window.
 *
 * IMPORTANT: save_current_cycle() is called BEFORE the new-slot step
 * so that app.last_saved_slot_start is updated; the v0.15.5 duplicate-
 * cycle guard depends on this ordering.
 */
static void finalize_past_window(int64_t session_start, int64_t now)
{
	LOG_INF("Resume Case 3: past cycle window");

	/* Finalize and save the interrupted cycle */
	cycle_finalize_with_gap_markers(&app.current_cycle, &app.cycle_cfg,
					SAMPLE_FLAG_BLE_GAP);
	stamp_cycle_battery();
	save_current_cycle();
	/* save_current_cycle() updated app.last_saved_slot_start */

	resume_new_slots_after_ble(session_start, now);
}

/*
 * Resume logic after BLE disconnect when a cycle was interrupted.
 * Reads RTC, classifies position relative to the cycle window, and
 * dispatches to the appropriate recovery path.
 */
static void resume_after_ble(int64_t session_start)
{
	int64_t now = rtc_get_timestamp();
	uint32_t cycle_start = app.current_cycle.start_timestamp;
	int64_t elapsed = now - (int64_t)cycle_start;

	LOG_INF("Resume: elapsed=%lld", elapsed);

	cycle_position_t pos = cycle_classify_position(elapsed, &app.cycle_cfg);

	/* The burst starts when the lid closes, which is up to one baseline
	 * interval before the nominal end of the baseline window. A cycle
	 * interrupted in that stretch has started its burst, so it must not
	 * resume baseline sampling. */
	if (pos == CYCLE_POS_IN_BASELINE && app.burst_start_uptime != 0) {
		LOG_INF("Resume: burst already started, treating as burst window");
		pos = CYCLE_POS_IN_BURST;
	}

	switch (pos) {
	case CYCLE_POS_BEFORE_START:
		/* Clock went backward (RTC re-synced during BLE) — we don't
		 * know how much wall time actually passed, so don't synthesize
		 * gap markers. Save what we have, mark incomplete, return. */
		LOG_WRN("Resume: negative elapsed time, returning to IDLE");
		app.current_cycle.status_flags |= STATUS_INCOMPLETE;
		stamp_cycle_battery();
		save_current_cycle();
		app.state = STATE_IDLE;
		return;

	case CYCLE_POS_IN_BASELINE:
		resume_in_baseline_window(elapsed);
		return;

	case CYCLE_POS_IN_BURST:
		LOG_INF("Resume Case 2: in burst window, save incomplete");
		cycle_finalize_with_gap_markers(&app.current_cycle, &app.cycle_cfg,
						SAMPLE_FLAG_BLE_GAP);
		stamp_cycle_battery();
		save_current_cycle();
		app.state = STATE_IDLE;
		return;

	case CYCLE_POS_PAST_END:
		finalize_past_window(session_start, now);
		return;
	}
}

static void handle_ble_mode(void)
{
	LOG_INF("=== BLE mode ===");
	app.ble_entry_uptime = k_uptime_get();

	/* Cancel any pending reed disconnect work left over from the ISR
	 * that triggered this BLE mode entry. Without this, the deferred
	 * disconnect can fire after a connection is established during
	 * sensor warmup, tearing down the live connection. */
	power_cancel_reed_disconnect();

	/* No connection exists at mode entry, so any DISCONNECTED bit here
	 * is a stale late-poster from a previous session (e.g. a disconnect
	 * callback that beat the 5 s grace but lost to the slate clear).
	 * Clear it so it can't instantly eject the next connected loop.
	 * A CO2-cal bit here is a request that raced the end of the previous
	 * session; it must not run now. */
	k_event_clear(&app_events, EVENT_BLE_DISCONNECTED | EVENT_CO2_CAL |
		      EVENT_POWER_OFF | EVENT_CYCLE_END);
	ble_service_co2_cal_abandon();
	ble_service_power_off_reset();

	/* Start advertising immediately — sensor init is deferred until
	 * after connection so the event loop stays responsive during
	 * discovery and bonding. Live readings set SAMPLE_FLAG_CO2_ERROR
	 * until warmup completes (~10s after connection). */
	/* A card swapped since the last IDLE check is reloaded before
	 * advertising, so the app reads the new card's settings at connect
	 * (one mount and a header read, about 0.6 s). */
	storage_verify_presence();
	reload_after_card_swap();

	led_alarm_announce();
	int adv_ret = ble_service_start_advertising();
	if (adv_ret) {
		LOG_ERR("Advertising failed (%d), returning to IDLE", adv_ret);
		goto ble_cleanup;
	}

	/* Wait for connection or timeout.
	 * Reed switch escape is handled directly in the ISR
	 * (ble_service_disconnect) — no event mask needed. */
	{
		uint32_t events = 0;
		int adv_remaining = BLE_ADV_TIMEOUT_MIN * 60;
		while (events == 0 && adv_remaining > 0) {
			bool blue_on = led_toggle();
			power_feed_watchdog();
			if (!blue_on && alarm_flags()) {
				/* Red flash in the blue-off half of the blink */
				led_alarm_set(true);
				events = k_event_wait(&app_events,
					EVENT_BLE_CONNECTED,
					false, K_MSEC(ALARM_FLASH_MS));
				led_alarm_set(false);
				if (events == 0) {
					events = k_event_wait(&app_events,
						EVENT_BLE_CONNECTED,
						false, K_MSEC(1000 - ALARM_FLASH_MS));
				}
			} else {
				events = k_event_wait(&app_events,
					EVENT_BLE_CONNECTED,
					false, K_SECONDS(1));
			}
			adv_remaining--;
		}
		k_event_clear(&app_events, events);

		/* Advertising timed out with no connection seen in the loop.
		 * A peripheral connection can still land in the race window
		 * between the timeout firing and advertising actually stopping.
		 * Stop advertising, then re-check for a just-established
		 * connection; if one landed, pick it up and run the same
		 * connected loop a normal connection takes instead of
		 * orphaning it toward IDLE. The connected loop never re-waits
		 * for EVENT_BLE_CONNECTED, so consuming the bit here is safe. */
		if (!(events & EVENT_BLE_CONNECTED)) {
			ble_service_stop_advertising();
			if (k_event_test(&app_events, EVENT_BLE_CONNECTED)) {
				events |= EVENT_BLE_CONNECTED; /* divert into the connected block below */
				k_event_clear(&app_events, EVENT_BLE_CONNECTED);
				LOG_INF("BLE: connection landed at advertising timeout, picking it up");
			}
		}

		if (events & EVENT_BLE_CONNECTED) {
			LOG_INF("BLE connected");
			led_set(true);

			/* Init sensors now that connection is established.
			 * Use the deferred (non-blocking) variant so the main
			 * thread can enter the connected loop immediately and
			 * remain responsive to disconnects, test cycles, etc.
			 * Live readings set SAMPLE_FLAG_CO2_ERROR until the
			 * ~10s CO2 warmup completes. */
			LOG_INF("BLE: starting sensor init (non-blocking)");
			power_5v_enable(true);
			k_sleep(K_MSEC(10));
			sensors_init_deferred();
			LOG_INF("BLE: sensors warming up, entering connected loop (events=0x%08x)",
				k_event_test(&app_events, 0xFFFFFFFF));

			/* Idle deadline against uptime; 0 = disabled. Refreshed
			 * by GATT activity and test cycles. */
			int64_t idle_deadline_ms = (app.config.idle_timeout_sec == 0)
				? 0
				: k_uptime_get() + (int64_t)app.config.idle_timeout_sec * 1000;

			/* Nonzero after we request a disconnect (idle timeout):
			 * bt_conn_disconnect() is async, so keep looping until
			 * the DISCONNECTED event arrives and is consumed HERE.
			 * Breaking early would orphan the bit past ble_cleanup's
			 * slate clear and poison the next session. Bounded so a
			 * lost callback can't trap us. */
			int64_t disconnect_grace_deadline_ms = 0;
			bool disconnect_retried = false;

			while (true) {
				/* Cap every wait so the watchdog gets fed even in
				 * a quiet connection — see WDT_FEED_SLICE_SEC. */
				int64_t wait_ms = WDT_FEED_SLICE_SEC * 1000;
				if (disconnect_grace_deadline_ms != 0) {
					int64_t grace = disconnect_grace_deadline_ms - k_uptime_get();
					if (grace <= 0) {
						/* Leaving with the link still up would let the
						 * next IDLE entry write app.config while a BT RX
						 * config write handler writes it too. Ask once
						 * more and give it another grace period first. */
						if (!disconnect_retried &&
						    ble_service_is_connected()) {
							LOG_WRN("BLE: no disconnect event within grace, asking again");
							ble_service_disconnect();
							disconnect_retried = true;
							disconnect_grace_deadline_ms = k_uptime_get() + 5000;
							continue;
						}
						LOG_WRN("BLE: no disconnect event within grace, leaving");
						break;
					}
					if (grace < wait_ms) {
						wait_ms = grace;
					}
				} else if (idle_deadline_ms != 0) {
					int64_t remain = idle_deadline_ms - k_uptime_get();
					if (remain <= 0) {
						LOG_WRN("BLE idle timeout (%us, no activity)",
							app.config.idle_timeout_sec);
						ble_service_notify_disconnect_reason(DISCONNECT_REASON_IDLE_TIMEOUT);
						ble_service_disconnect();
						disconnect_grace_deadline_ms = k_uptime_get() + 5000;
						continue;
					}
					if (remain < wait_ms) {
						wait_ms = remain;
					}
				}

				uint32_t conn_events = k_event_wait(&app_events,
					EVENT_BLE_DISCONNECTED |
					EVENT_TEST_CYCLE | EVENT_CO2_CAL | EVENT_BLE_ACTIVITY |
					EVENT_POWER_OFF | EVENT_CYCLE_END,
					false, K_MSEC(wait_ms));

				power_feed_watchdog();

				/* ACTIVITY-only wakes happen per transfer chunk
				 * (~100 Hz during downloads) — don't log those. */
				if ((conn_events & ~EVENT_BLE_ACTIVITY) != 0) {
					LOG_INF("BLE: conn loop woke (events=0x%08x)", conn_events);
				}

				if (conn_events & EVENT_BLE_ACTIVITY) {
					k_event_clear(&app_events, EVENT_BLE_ACTIVITY);
					if (idle_deadline_ms != 0) {
						idle_deadline_ms = k_uptime_get()
							+ (int64_t)app.config.idle_timeout_sec * 1000;
					}
				}
				if (conn_events & EVENT_TEST_CYCLE) {
					k_event_clear(&app_events, EVENT_TEST_CYCLE);
					test_cycle_run();
					power_feed_watchdog();
					if (idle_deadline_ms != 0) {
						idle_deadline_ms = k_uptime_get()
							+ (int64_t)app.config.idle_timeout_sec * 1000;
					}
					/* No `continue` — a disconnect that arrived with
					 * (or during) the test cycle is handled below or
					 * on the next wake; the bit survives because all
					 * waits are reset=false now. */
				}
				if (conn_events & EVENT_CO2_CAL) {
					k_event_clear(&app_events, EVENT_CO2_CAL);
					/* Main is the sensor owner: the calibration
					 * runs here like the test cycle, never in the
					 * GATT callback. Blocks for up to ~45 s; `conn_events`
					 * was captured before the calibration started, so a
					 * disconnect that arrives during it isn't seen by this
					 * iteration's checks below. The bit stays pending
					 * (reset=false) and the idle deadline was just
					 * refreshed, so it's picked up on the next loop pass:
					 * the next k_event_wait returns immediately. */
					ble_service_co2_cal_run();
					power_feed_watchdog();
					if (idle_deadline_ms != 0) {
						idle_deadline_ms = k_uptime_get()
							+ (int64_t)app.config.idle_timeout_sec * 1000;
					}
				}
				if (conn_events & EVENT_CYCLE_END) {
					/* Before the DISCONNECTED check, so a link
					 * which drops now cannot make the cleanup
					 * resume the cycle as well. */
					k_event_clear(&app_events, EVENT_CYCLE_END);
					end_interrupted_cycle();
				}
				if (conn_events & EVENT_POWER_OFF) {
					k_event_clear(&app_events, EVENT_POWER_OFF);
					/* Power Off (0x002D) accepted. Tell the app why
					 * the link drops, give the notify and the write
					 * response a second to leave, then disconnect
					 * through the same grace path as the idle
					 * timeout. ble_cleanup reads the request and
					 * shuts down instead of resuming. If the link is
					 * already gone, or a disconnect is already under
					 * way, there is nothing to send. */
					if (!(conn_events & EVENT_BLE_DISCONNECTED) &&
					    disconnect_grace_deadline_ms == 0 &&
					    ble_service_is_connected()) {
						LOG_WRN("BLE: power off requested, disconnecting");
						ble_service_notify_disconnect_reason(DISCONNECT_REASON_POWER_OFF);
						k_sleep(K_SECONDS(1));
						ble_service_disconnect();
						disconnect_grace_deadline_ms = k_uptime_get() + 5000;
					}
				}
				if (conn_events & EVENT_BLE_DISCONNECTED) {
					k_event_clear(&app_events, EVENT_BLE_DISCONNECTED);
					LOG_INF("BLE disconnected");
					break;
				}
				/* conn_events == 0 with deadline remaining: feed-only
				 * wake — loop. */
			}
		} else {
			LOG_INF("BLE advertising timeout, no connection");
		}
	}

ble_cleanup:
	led_alarm_set(false);
	LOG_INF("BLE: cleanup");
	led_set(false);
	ble_service_stop_advertising();

	/* Backstop: unconditionally stop the per-session live-stream timer
	 * and lid-state poll. disconnected() also stops them, but the 5 s
	 * disconnect grace can expire before link-layer termination, so
	 * ble_cleanup can run without disconnected() having stopped them —
	 * leaving them firing notifications against a torn-down session
	 * (sensor-bus concurrency window). Idempotent, so safe here even
	 * when disconnected() already ran. */
	ble_service_stop_session_timers();

	/* BLE mode owns these bits — leave with a clean slate so stale
	 * session events can't fire later waits. A reed press during BLE
	 * mode is handled by the reed disconnect work in power.c; the bit
	 * itself has no waiter here, so discard it — without this clear it
	 * would bounce the device straight back into BLE mode from IDLE. */
	k_event_clear(&app_events, EVENT_REED_SWITCH | EVENT_BLE_CONNECTED |
		      EVENT_BLE_DISCONNECTED | EVENT_TEST_CYCLE | EVENT_CO2_CAL |
		      EVENT_BLE_ACTIVITY | EVENT_POWER_OFF | EVENT_CYCLE_END);
	ble_service_co2_cal_abandon();

	/* Clean up — power down sensors and 5V */
	sensors_shutdown();
	power_5v_enable(false);

	/* Power Off (0x002D): no resume. A download aborted by the
	 * disconnect may still hold the SD mount for its current step, so
	 * wait (bounded) for the transfer to go idle, then let the state
	 * machine run shutdown(): an interrupted cycle is saved as
	 * incomplete, the RAM ring drained (or counted as dropped), the lid
	 * closed, System OFF. A reed swipe wakes the unit, which then
	 * advertises at once (see the end of main()). */
	if (ble_service_power_off_requested()) {
		if (!ble_service_wait_transfer_idle(5000)) {
			LOG_WRN("Power off: transfer still busy after 5 s, shutting down anyway");
		}
		power_feed_watchdog();
		app.state = STATE_SHUTDOWN;
		return;
	}

	/* Re-sync RTC offset after BLE session (user may have synced time) */
	rtc_sync_internal_time();

	/* Resume logic: if a cycle was active when BLE was entered,
	 * calculate where we should be and resume or save. Otherwise the
	 * session began in IDLE: any slot which opened during it gets the
	 * same treatment as the slots after an interrupted cycle. */
	int64_t now = rtc_get_timestamp();
	int64_t session_start = ble_session_start(now);
	if (app.cycle_active) {
		resume_after_ble(session_start);
	} else {
		LOG_INF("BLE session from IDLE: %lld s, checking for slots opened in it",
			now - session_start);
		resume_new_slots_after_ble(session_start, now);
	}
}

/* Validate app.config after a load (boot or IDLE retry): clamp, check the
 * cross-field invariants, derive counts, snapshot config_last_good, reload
 * the servo. The backup-and-reset path runs only when the config really
 * came from the card — a device that never read config.txt must not
 * replace it. */
static void apply_config_after_load(void)
{
	config_validate(&app.config);
	if (!config_validate_invariants(&app.config)) {
		if (app.config_loaded) {
			LOG_ERR("Config invalid after load, backing up and resetting");
			storage_backup_config();
			config_set_defaults(&app.config);
			storage_save_config(&app.config);
			LOG_WRN("Config reset to defaults, backup saved as config.txt.bak");
		} else {
			/* Unreachable: compiled defaults always pass. Kept so the
			 * gate is explicit. */
			config_set_defaults(&app.config);
		}
	}
	app.baseline_count = app.config.baseline_duration_min * 60
			   / app.config.baseline_interval_sec;
	app.burst_count = app.config.burst_duration_min * 60
			/ app.config.burst_interval_sec;
	config_last_good = app.config;
	servo_load_config(&app.config);
	note_settings_marker();
}

/* Record the measurement-settings marker for the config in force, only when
 * it came from (or went to) the card: never for defaults after a failed
 * load, so a card read error does not look like a settings change. */
static void note_settings_marker(void)
{
	if (app.config_loaded) {
		alarm_smark_note(config_settings_hash(&app.config));
	}
}

/* A new cycle record has started under the current settings: the first one
 * after a marker change dates it. */
static void mark_cycle_start_for_settings(void)
{
	alarm_smark_cycle_start(app.current_cycle.start_timestamp, rtc_time_valid());
}

int main(void)
{
#if defined(CONFIG_USB_DEVICE_STACK) || defined(CONFIG_USB_DEVICE_STACK_NEXT)
	k_sleep(K_SECONDS(3));
#endif

	LOG_INF("========================================");
	LOG_INF("  Fluxbot v%d.%d.%d", APP_VERSION_MAJOR, APP_VERSION_MINOR, APP_PATCHLEVEL);
	LOG_INF("========================================");

#ifdef CONFIG_BOOTLOADER_MCUBOOT
	/* DFU build only. An unconfirmed image is on its first boot after an
	 * over-the-air update (MCUboot's test swap). It is confirmed only
	 * once storage, config and BLE init have succeeded, below: a hang
	 * before that ends in a watchdog reset and a failure ends in System
	 * OFF, and at the next reset MCUboot swaps the previous image back.
	 * (A J-Link or first-install image carries no swap magic and reads
	 * as confirmed.) */
	bool post_update = !boot_is_img_confirmed();

	if (post_update) {
		LOG_WRN("First boot after an update: image not yet confirmed");
	}
#endif

#ifdef CONFIG_FLUXBOT_CO2_SUNRISE_PROVISION
	/* Bench-only build: provision Sunrise address at boot, then halt.
	 * The provisioning routine inside co2_sensor_init() blocks forever
	 * on completion so we never reach the cycle loop. */
	(void)co2_sensor_init();
#endif

	led_init();
	k_timer_start(&alarm_blink_timer, ALARM_BLINK_PERIOD, ALARM_BLINK_PERIOD);

	/* One-time hardware init */
	int ret = init_fresh();
	if (ret) {
		LOG_ERR("Hardware init failed: %d", ret);
		power_system_off();
		/* never returns */
	}

	apply_config_after_load();

	{
		uint32_t wdt_ms = ((uint32_t)app.config.wake_interval_min * 60U + 300U) * 1000U;
		power_setup_watchdog(wdt_ms);
	}

	ret = ble_service_init(&app.config);
	if (ret) {
		LOG_ERR("BLE init failed: %d", ret);
		power_system_off();
	}

#ifdef CONFIG_BOOTLOADER_MCUBOOT
	if (post_update) {
		ret = boot_write_img_confirmed();
		if (ret) {
			/* Left unconfirmed, the next reset reverts to the
			 * previous image, which is safe. */
			LOG_ERR("Image confirm failed: %d", ret);
		} else {
			LOG_INF("Updated image confirmed");
		}
	}
#endif

	/* Initialize servo at boot */
	power_5v_enable(true);
	k_sleep(K_MSEC(10));
	servo_load_config(&app.config);
	servo_init();
	power_5v_enable(false);

	servo_seed_position(power_hall_sensor_closed());

	if (power_hall_sensor_closed()) {
		LOG_WRN("Boot: lid closed, opening");
		servo_lid_open();
	}

	app.state = STATE_IDLE;

	/* A reed swipe woke the unit from System OFF (app power off, critical
	 * battery or a failed boot): the person is at the unit to connect, so
	 * advertise straight away rather than ask for a second swipe. The
	 * advertising and idle timeouts return it to IDLE as usual. */
	if (power_woke_from_system_off()) {
		LOG_INF("Boot: woken from System OFF, advertising");
		app.state = STATE_BLE_MODE;
	}
#ifdef CONFIG_BOOTLOADER_MCUBOOT
	/* The update arrived over BLE, so the person who sent it is at the
	 * unit: advertise straight away, so the app can reconnect and read
	 * the new version without a reed swipe. The BLE idle timeout returns
	 * the unit to IDLE as usual. */
	if (post_update) {
		app.state = STATE_BLE_MODE;
	}
#endif

	/* Main state machine loop */
	while (1) {
		switch (app.state) {
		case STATE_IDLE:
			handle_idle();
			break;
		case STATE_BASELINE:
			handle_baseline();
			break;
		case STATE_BURST:
			handle_burst();
			break;
		case STATE_SAVE:
			handle_save();
			break;
		case STATE_BLE_MODE:
			handle_ble_mode();
			break;
		case STATE_SHUTDOWN:
			shutdown();
			break;  /* never reached */
		default:
			LOG_ERR("Unknown state %d", app.state);
			app.state = STATE_IDLE;
			break;
		}
	}

	return 0;
}
