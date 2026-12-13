/* SPDX-License-Identifier: MIT */
/*
 * Fluxbot - Servo Module
 * PWM-driven lid control with spring-detent mechanism.
 *
 * The lid uses a spring mechanism — the servo pushes the lid to a
 * detent position, and the spring holds it there. After reaching
 * the target position, the servo returns to a neutral "rest"
 * position before PWM is stopped. This prevents mechanical rebound
 * when power is cut.
 *
 * PWM timing: 50 Hz (20 ms period), with pulse widths typically
 * 500–2500 µs controlling the servo angle.
 */

#include <zephyr/kernel.h>
#include <zephyr/device.h>
#include <zephyr/drivers/pwm.h>
#include <zephyr/drivers/gpio.h>
#include <zephyr/logging/log.h>

#include "servo.h"
#include "config.h"
#include "power.h"
#include "ble_service.h"

LOG_MODULE_REGISTER(servo, LOG_LEVEL_INF);

/*
 * Devicetree - PWM peripheral for servo
 * Expects a pwm node for the board's servo pin (see board overlay)
 */
#define SERVO_PWM_NODE  DT_ALIAS(servo_pwm)

/*
 * GPIO spec for forcing the PWM output low when stopped — from the
 * board overlay's zephyr,user node, so it tracks the board's servo
 * pin instead of a hardcoded port/pin.
 * nRF52 PWM doesn't fully release the pin on pulse=0; reconfiguring
 * as GPIO output-inactive ensures the servo goes limp.
 */

/*
 * PWM parameters
 */
#define SERVO_PERIOD_US     20000   /* 50 Hz */
#define SERVO_MIN_PULSE_US  500     /* Physical min */
#define SERVO_MAX_PULSE_US  2500    /* Physical max */

/*
 * Sequence timing (milliseconds)
 */
#define SETTLE_MS           200     /* Time to stabilize at target (no spring detent) */
#define REST_SETTLE_MS      500     /* Time to settle at rest before power cut */

/*
 * Module state
 */
static const struct pwm_dt_spec servo_pwm = PWM_DT_SPEC_GET(SERVO_PWM_NODE);
static const struct gpio_dt_spec servo_force_low =
    GPIO_DT_SPEC_GET(DT_PATH(zephyr_user), servo_force_low_gpios);
static bool initialized;
static bool holding;    /* Calibration hold mode */
static bool pwm_active; /* Track whether PWM is driving the pin */

/*
 * Configurable positions (microseconds)
 * Loaded from config, with compiled-in fallbacks.
 */
static uint16_t pos_open_us   = CONFIG_DEFAULT_SERVO_OPEN_US;
static uint16_t pos_closed_us = CONFIG_DEFAULT_SERVO_CLOSED_US;
static uint16_t pos_rest_us   = CONFIG_DEFAULT_SERVO_REST_US;
static uint8_t  rest_enabled = CONFIG_DEFAULT_SERVO_REST_ENABLED;
static uint16_t move_duration_ms = CONFIG_DEFAULT_SERVO_MOVE_DURATION_MS;
static uint16_t pos_current_us;    /* Tracks servo arm position for incremental stepping */

/*
 * Set PWM pulse width in microseconds.
 */
static int set_pulse(uint16_t pulse_us)
{
    if (pulse_us < SERVO_MIN_PULSE_US || pulse_us > SERVO_MAX_PULSE_US) {
        LOG_WRN("Pulse %d us out of range (%d–%d)",
                pulse_us, SERVO_MIN_PULSE_US, SERVO_MAX_PULSE_US);
        /* Clamp rather than reject — safer for the servo */
        if (pulse_us < SERVO_MIN_PULSE_US) pulse_us = SERVO_MIN_PULSE_US;
        if (pulse_us > SERVO_MAX_PULSE_US) pulse_us = SERVO_MAX_PULSE_US;
    }

    int ret = pwm_set_dt(&servo_pwm, PWM_USEC(SERVO_PERIOD_US), PWM_USEC(pulse_us));
    if (!ret) {
        pwm_active = true;
        pos_current_us = pulse_us;
    }
    return ret;
}

/*
 * Stop PWM output (servo goes limp).
 *
 * The nRF52 PWM peripheral doesn't fully release the pin when
 * pulse is set to 0 — it holds the pin in a polarity-dependent
 * state. To ensure no signal reaches the servo, we reconfigure
 * the pin as GPIO output low. The next pwm_set_dt() call will
 * reclaim the pin for PWM automatically.
 */
static int stop_pwm(void)
{
    /* Set pulse to 0 first */
    pwm_set_dt(&servo_pwm, PWM_USEC(SERVO_PERIOD_US), 0);

    /* Force pin low via GPIO to truly stop the servo */
    gpio_pin_configure_dt(&servo_force_low, GPIO_OUTPUT_INACTIVE);

    pwm_active = false;
    return 0;
}

/*
 * Move servo smoothly from current position to target over move_duration_ms.
 * Steps in ~20ms increments (matching 50Hz PWM period).
 * If move_duration_ms == 0, jumps instantly.
 * Returns 0 on success, negative on PWM failure.
 */
static int smooth_move(uint16_t target_us)
{
    if (move_duration_ms == 0 || pos_current_us == target_us) {
        return set_pulse(target_us);
    }

    uint16_t start_us = pos_current_us;
    int num_steps = move_duration_ms / 20;
    if (num_steps < 2) {
        num_steps = 2;
    }

    int32_t delta = (int32_t)target_us - (int32_t)start_us;

    for (int i = 1; i < num_steps; i++) {
        uint16_t pos = (uint16_t)(start_us + (delta * i) / num_steps);
        int ret = set_pulse(pos);
        if (ret) {
            return ret;
        }
        k_sleep(K_MSEC(20));
    }

    /* Final step lands exactly on target */
    return set_pulse(target_us);
}

/* Settle time scaled for the servo to physically reach target.
 * When smooth_move slewed (move_duration_ms > 0), the servo tracked the
 * move and only the small final step remains — base settle is enough.
 * When smooth_move was instant (move_duration_ms == 0), the full delta
 * still has to happen here, so allow ~1 ms per us of pulse change.
 * Without this scaling, autonomous lid ops with move_duration_ms == 0
 * cut PWM before the servo could traverse the configured open/closed
 * swing; the servo would only jerk a fraction of the way.
 */
static uint32_t scaled_settle_ms(uint32_t base, bool slewed,
                                 uint16_t from_us, uint16_t to_us)
{
    if (slewed) {
        return base;
    }
    uint16_t delta = (to_us > from_us) ? to_us - from_us : from_us - to_us;
    return base + delta;
}

/* Move to target, settle, optionally return to rest, stop PWM. */
static int run_sequence(uint16_t target_us, const char *action)
{
    int ret;
    int64_t t0 = k_uptime_get();
    uint16_t start_us = pos_current_us;

    LOG_DBG("Servo %s: target=%d us, rest=%d us (rest_enabled=%d, move_ms=%d)",
            action, target_us, pos_rest_us, rest_enabled, move_duration_ms);

    /* pos_current_us is inferred from the single hall bit
     * (servo_seed_position), so "already at the target" may be wrong: the
     * servo can sit anywhere in its swing. smooth_move() then jumps in one
     * step instead of slewing, so allow the full open-closed travel time
     * before cutting PWM, as if the move came from the other extreme. A
     * real slew (move_duration_ms > 0, start != target) only needs the
     * base settle. */
    bool slewed = (move_duration_ms > 0) && (start_us != target_us);
    uint16_t from_us = start_us;
    if (start_us == target_us) {
        from_us = (target_us == pos_open_us) ? pos_closed_us : pos_open_us;
    }

    ret = smooth_move(target_us);
    if (ret) {
        LOG_ERR("Servo %s: move failed: %d", action, ret);
        return ret;
    }

    k_sleep(K_MSEC(scaled_settle_ms(SETTLE_MS, slewed, from_us, target_us)));

    if (rest_enabled) {
        uint16_t rest_from_us = pos_current_us;
        bool rest_slewed = (move_duration_ms > 0) &&
                           (rest_from_us != pos_rest_us);
        ret = smooth_move(pos_rest_us);
        if (ret) {
            LOG_ERR("Servo %s: rest move failed: %d", action, ret);
        }
        k_sleep(K_MSEC(scaled_settle_ms(REST_SETTLE_MS, rest_slewed,
                                        rest_from_us, pos_rest_us)));
    }

    stop_pwm();

    LOG_INF("Servo %s complete (%lld ms)", action, k_uptime_get() - t0);
    return ret;
}

/*
 * Public API
 */

int servo_init(void)
{
    if (!pwm_is_ready_dt(&servo_pwm)) {
        LOG_ERR("Servo PWM device not ready");
        return -ENODEV;
    }

    stop_pwm();

    holding = false;
    initialized = true;
    return 0;
}

int servo_open_lid(void)
{
    if (!initialized) return -ENODEV;

    return run_sequence(pos_open_us, "open");
}

int servo_close_lid(void)
{
    if (!initialized) return -ENODEV;

    return run_sequence(pos_closed_us, "close");
}

int servo_set_position(uint16_t pulse_us)
{
    if (!initialized) return -ENODEV;
    if (!holding) {
        LOG_WRN("Servo set position rejected: hold not enabled");
        return -EACCES;
    }

    LOG_INF("Servo set position: %d us", pulse_us);
    return smooth_move(pulse_us);
}

int servo_hold_enable(bool enable)
{
    if (!initialized) return -ENODEV;

    holding = enable;
    if (!enable) {
        stop_pwm();
        LOG_INF("Servo hold released");
    } else {
        LOG_INF("Servo hold enabled");
    }
    return 0;
}

void servo_load_config(const struct fluxbot_config *config)
{
    if (config->servo_open_us > 0) {
        pos_open_us = config->servo_open_us;
    }
    if (config->servo_closed_us > 0) {
        pos_closed_us = config->servo_closed_us;
    }
    if (config->servo_rest_us > 0) {
        pos_rest_us = config->servo_rest_us;
    }
    rest_enabled = config->servo_rest_enabled;
    move_duration_ms = config->servo_move_duration_ms;

    /* Only set initial position on first load (boot, before servo_init).
     * During BLE, servo is already initialized — preserve current position
     * so smooth_move() doesn't jump from a stale reference. */
    if (!initialized) {
        pos_current_us = pos_open_us;
    }

    LOG_INF("Servo config loaded (open=%d, closed=%d, rest=%d us, "
            "rest_en=%d, move_ms=%d)",
            pos_open_us, pos_closed_us, pos_rest_us,
            rest_enabled, move_duration_ms);
}

uint16_t servo_get_rest_us(void)
{
    return pos_rest_us;
}

void servo_seed_position(bool is_closed)
{
    pos_current_us = is_closed ? pos_closed_us : pos_open_us;
}

int servo_lid_close(void)
{
    bool closed = false;

    servo_seed_position(power_hall_sensor_closed());

    for (int attempt = 1; attempt <= 3; attempt++) {
        power_5v_enable(true);
        k_sleep(K_MSEC(10));
        int ret = servo_close_lid();

        if (ret == 0) {
            for (int i = 0; i < 10; i++) {
                if (power_hall_sensor_closed()) {
                    closed = true;
                    break;
                }
                k_sleep(K_MSEC(10));
            }
        }

        power_5v_enable(false);

        if (closed) {
            LOG_INF("Lid closed (attempt %d)", attempt);
            ble_service_clear_lid_status();
            return 0;
        }
        LOG_WRN("Lid close attempt %d/3 failed", attempt);
        if (attempt < 3) {
            servo_seed_position(power_hall_sensor_closed());
            k_sleep(K_MSEC(500));
        }
    }

    LOG_ERR("Lid close failed after 3 attempts");
    return -EIO;
}

int servo_lid_open(void)
{
    bool opened = false;

    servo_seed_position(power_hall_sensor_closed());

    for (int attempt = 1; attempt <= 3; attempt++) {
        power_5v_enable(true);
        k_sleep(K_MSEC(10));
        int ret = servo_open_lid();
        opened = (ret == 0) && !power_hall_sensor_closed();
        power_5v_enable(false);

        if (opened) {
            LOG_INF("Lid opened (attempt %d)", attempt);
            ble_service_clear_lid_status();
            return 0;
        }
        LOG_WRN("Lid open attempt %d/3 failed", attempt);
        if (attempt < 3) {
            servo_seed_position(power_hall_sensor_closed());
            k_sleep(K_MSEC(500));
        }
    }

    LOG_ERR("Lid open failed after 3 attempts");
    return -EIO;
}
