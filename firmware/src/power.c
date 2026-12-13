/* SPDX-License-Identifier: MIT */
/*
 * Fluxbot - Power Management Module
 *
 * GPIO pins are referenced via device tree. On prototyping boards
 * without the full power circuit, missing nodes are detected at
 * init and functions degrade gracefully:
 *   - power_5v_enable() → no-op
 *   - power_sd_enable() → no-op
 *   - power_get_battery_mv() → returns 0 (unknown)
 *   - power_hall_sensor_closed() → returns false (assume open)
 *   - power_feed_watchdog() → feeds if configured
 *
 * Device tree nodes expected (all optional; pins per the default overlay):
 *   buck5v_en_gpios  → zephyr,user node  (D2 / P0.28)
 *   sd_power_gpios   → zephyr,user node  (D6 / P1.11)
 *   hall_gpios       → zephyr,user node  (D3 / P0.29)
 *   reed_gpios       → zephyr,user node  (D1 / P0.03)
 *   io-channels      → zephyr,user node  (ADC on D3 / P0.29)
 */

#include <zephyr/kernel.h>
#include <zephyr/device.h>
#include <zephyr/drivers/gpio.h>
#include <zephyr/drivers/adc.h>
#include <zephyr/drivers/watchdog.h>
#include <zephyr/sys/reboot.h>
#include <zephyr/logging/log.h>
#include <hal/nrf_gpio.h>
#include <hal/nrf_power.h>

#include "power.h"
#include "app_event.h"
#include "ble_service.h"

LOG_MODULE_REGISTER(power, LOG_LEVEL_INF);

/*
 * Watchdog
 */
#define WDT_NODE            DT_ALIAS(watchdog0)

#if DT_NODE_EXISTS(WDT_NODE)
static const struct device *wdt_dev;
static int wdt_channel_id = -1;
#endif

/*
 * GPIO: 5V buck enable (D2)
 */
#define HAS_5V_EN DT_NODE_HAS_PROP(DT_PATH(zephyr_user), buck5v_en_gpios)
#if HAS_5V_EN
static const struct gpio_dt_spec buck5v_en =
    GPIO_DT_SPEC_GET(DT_PATH(zephyr_user), buck5v_en_gpios);
#endif

/*
 * GPIO: SD card power FET (D6)
 */
#define HAS_SD_POWER DT_NODE_HAS_PROP(DT_PATH(zephyr_user), sd_power_gpios)
#if HAS_SD_POWER
static const struct gpio_dt_spec sd_power =
    GPIO_DT_SPEC_GET(DT_PATH(zephyr_user), sd_power_gpios);
#endif

/*
 * GPIO: Hall effect sensor (D2, digital read)
 */
#define HAS_HALL DT_NODE_HAS_PROP(DT_PATH(zephyr_user), hall_gpios)
#if HAS_HALL
static const struct gpio_dt_spec hall_sensor =
    GPIO_DT_SPEC_GET(DT_PATH(zephyr_user), hall_gpios);
#endif

/*
 * GPIO: Reed switch (D0, interrupt)
 */
#define HAS_REED DT_NODE_HAS_PROP(DT_PATH(zephyr_user), reed_gpios)
#if HAS_REED
static const struct gpio_dt_spec reed_switch =
    GPIO_DT_SPEC_GET(DT_PATH(zephyr_user), reed_gpios);
static struct gpio_callback reed_cb;
#endif

/*
 * ADC: Battery voltage on D2
 * Uses Zephyr's io-channels binding on the zephyr,user node.
 */
#define HAS_BATTERY_ADC DT_NODE_HAS_PROP(DT_PATH(zephyr_user), io_channels)
#if HAS_BATTERY_ADC
static const struct adc_dt_spec battery_adc =
    ADC_DT_SPEC_GET(DT_PATH(zephyr_user));
static int16_t adc_buf;
static struct adc_sequence adc_seq = {
    .buffer = &adc_buf,
    .buffer_size = sizeof(adc_buf),
};
#endif

/* Serializes battery ADC sampling against hall reads: the ADC read
 * temporarily drops the hall pull-up on the shared pin, and a hall
 * read during that window would see a floating node. Also prevents
 * two concurrent battery reads from interleaving the drop/restore. */
static K_MUTEX_DEFINE(hall_adc_lock);

/*
 * Reed switch ISR callback
 */
#if HAS_REED
static void reed_disconnect_work_handler(struct k_work *work)
{
    ARG_UNUSED(work);
    ble_service_notify_disconnect_reason(DISCONNECT_REASON_REED_SWITCH);
    ble_service_disconnect();
}
static K_WORK_DEFINE(reed_disconnect_work, reed_disconnect_work_handler);

/* Debounce: suppress bounces within this window after an accepted edge.
 * The reed switch can fire multiple edges from a single physical activation
 * (magnet bounce, EMI), which without debounce would submit multiple
 * disconnect work items and post multiple EVENT_REED_SWITCH events. */
#define REED_DEBOUNCE_MS 500
static int64_t reed_last_isr_ms;

static void reed_isr(const struct device *dev, struct gpio_callback *cb,
                     uint32_t pins)
{
    ARG_UNUSED(dev);
    ARG_UNUSED(cb);
    ARG_UNUSED(pins);

    int64_t now = k_uptime_get();
    if ((now - reed_last_isr_ms) < REED_DEBOUNCE_MS) {
        return;
    }
    reed_last_isr_ms = now;

    printk("[ISR] reed switch\n");
    main_post_event(EVENT_REED_SWITCH);
    /* Force-disconnect any active BLE connection via workqueue.
     * bt_conn_disconnect() is not ISR-safe, so defer to the
     * system workqueue. k_work_submit() is ISR-safe. */
    k_work_submit(&reed_disconnect_work);
}
#endif

/*
 * Public API
 */

/* RESETREAS as read at boot, kept because the register is cleared below */
static uint32_t boot_reset_reason;

static void log_reset_reason(void)
{
#ifdef CONFIG_SOC_NRF52840
    uint32_t reas = NRF_POWER->RESETREAS;
    boot_reset_reason = reas;
    /* Write-1-to-clear so the next reset reports fresh bits */
    NRF_POWER->RESETREAS = reas;

    if (reas == 0) {
        LOG_INF("Reset reason: power-on or brownout (RESETREAS=0)");
        return;
    }

    LOG_INF("Reset reason: RESETREAS=0x%08x%s%s%s%s%s%s%s%s%s",
            reas,
            (reas & POWER_RESETREAS_RESETPIN_Msk) ? " pin"     : "",
            (reas & POWER_RESETREAS_DOG_Msk)      ? " watchdog": "",
            (reas & POWER_RESETREAS_SREQ_Msk)     ? " soft"    : "",
            (reas & POWER_RESETREAS_LOCKUP_Msk)   ? " lockup"  : "",
            (reas & POWER_RESETREAS_OFF_Msk)      ? " off-wake": "",
            (reas & POWER_RESETREAS_LPCOMP_Msk)   ? " lpcomp"  : "",
            (reas & POWER_RESETREAS_DIF_Msk)      ? " debug"   : "",
            (reas & POWER_RESETREAS_NFC_Msk)      ? " nfc"     : "",
            (reas & POWER_RESETREAS_VBUS_Msk)     ? " vbus"    : "");
#endif
}

int power_init(void)
{
    int ret = 0;

    log_reset_reason();
    LOG_INF("Power init...");

    /* --- 5V buck enable --- */
#if HAS_5V_EN
    if (gpio_is_ready_dt(&buck5v_en)) {
        ret = gpio_pin_configure_dt(&buck5v_en, GPIO_OUTPUT_INACTIVE);
        if (ret) {
            LOG_ERR("5V enable GPIO config failed: %d", ret);
            return ret;
        }
        LOG_INF("  5V buck enable: ready");
    }
#else
    LOG_WRN("  5V buck enable: not configured");
#endif

    /* --- SD card power --- */
#if HAS_SD_POWER
    if (gpio_is_ready_dt(&sd_power)) {
        ret = gpio_pin_configure_dt(&sd_power, GPIO_OUTPUT_INACTIVE);
        if (ret) {
            LOG_ERR("SD power GPIO config failed: %d", ret);
            return ret;
        }
        LOG_INF("  SD power: ready");
    }
#else
    LOG_WRN("  SD power: not configured");
#endif

    /* --- Hall sensor (D2 digital input) --- */
#if HAS_HALL
    if (gpio_is_ready_dt(&hall_sensor)) {
        ret = gpio_pin_configure_dt(&hall_sensor, GPIO_INPUT | GPIO_PULL_UP);
        if (ret) {
            LOG_ERR("Hall sensor GPIO config failed: %d", ret);
            return ret;
        }
        LOG_INF("  Hall sensor: ready");
    }
#else
    LOG_WRN("  Hall sensor: not configured");
#endif

    /* --- Battery ADC --- */
#if HAS_BATTERY_ADC
    if (adc_is_ready_dt(&battery_adc)) {
        ret = adc_channel_setup_dt(&battery_adc);
        if (ret) {
            LOG_ERR("ADC channel setup failed: %d", ret);
            return ret;
        }
        ret = adc_sequence_init_dt(&battery_adc, &adc_seq);
        if (ret) {
            LOG_ERR("ADC sequence init failed: %d", ret);
            return ret;
        }
        LOG_INF("  Battery ADC: ready");
    }
#else
    LOG_WRN("  Battery ADC: not configured");
#endif

    /* --- Reed switch (configured later in setup_wake_sources) --- */
#if HAS_REED
    LOG_INF("  Reed switch: available");
#else
    LOG_WRN("  Reed switch: not configured");
#endif

    /* --- Watchdog --- deferred to power_setup_watchdog() (installed at boot) --- */
    LOG_INF("  Watchdog: setup deferred (installed at boot)");

    LOG_INF("Power init complete");
    (void)ret;
    return 0;
}

void power_5v_enable(bool enable)
{
#if HAS_5V_EN
    gpio_pin_set_dt(&buck5v_en, enable ? 1 : 0);
    LOG_DBG("5V buck %s", enable ? "on" : "off");
#else
    ARG_UNUSED(enable);
#endif
}

void power_sd_enable(bool enable)
{
#if HAS_SD_POWER
    gpio_pin_set_dt(&sd_power, enable ? 1 : 0);
    LOG_INF("SD power %s", enable ? "ON" : "OFF");
#else
    ARG_UNUSED(enable);
#endif
}

uint16_t power_get_battery_mv(void)
{
#if HAS_BATTERY_ADC
    int ret;
    int32_t val_mv;

    if (!adc_is_ready_dt(&battery_adc)) {
        return 0;
    }

    /*
     * The hall pull-up (internal ~13K, applied at init) sits on the same
     * node as the battery divider on XIAO (shared D2) and would pin the
     * divider during sampling. Drop it for the ADC read, let the node
     * settle through the 1M/330K divider, restore it after. This is the
     * ONLY place allowed to reconfigure the hall pin at runtime.
     * hall_adc_lock keeps hall reads out of the no-pull window.
     */
    k_mutex_lock(&hall_adc_lock, K_FOREVER);
#if HAS_HALL
    gpio_pin_configure_dt(&hall_sensor, GPIO_INPUT);
    k_sleep(K_MSEC(1));     /* node settles through ~250K Thevenin */
#endif
    ret = adc_read_dt(&battery_adc, &adc_seq);
#if HAS_HALL
    gpio_pin_configure_dt(&hall_sensor, GPIO_INPUT | GPIO_PULL_UP);
#endif
    k_mutex_unlock(&hall_adc_lock);
    if (ret) {
        LOG_ERR("ADC read failed: %d", ret);
        return 0;
    }

    /* Convert raw ADC to millivolts at the pin */
    val_mv = adc_buf;
    ret = adc_raw_to_millivolts_dt(&battery_adc, &val_mv);
    if (ret) {
        LOG_ERR("ADC conversion failed: %d", ret);
        return 0;
    }

    /*
     * Compensate for voltage divider:
     *   V_pin = V_bat × R_low / (R_high + R_low)
     *   V_bat = V_pin × (R_high + R_low) / R_low
     *
     * 64-bit multiply: val_mv × 1,332,000 overflows uint32 above
     * val_mv ≈ 3224, and ADC full-scale (3.6 V) exceeds that.
     * Clamp negatives (ADC noise near 0 V) and the uint16 result.
     */
    if (val_mv < 0) {
        val_mv = 0;
    }
    uint64_t battery_mv = ((uint64_t)val_mv * (DIVIDER_R_HIGH + DIVIDER_R_LOW))
                          / DIVIDER_R_LOW;
    if (battery_mv > UINT16_MAX) {
        battery_mv = UINT16_MAX;
    }

    LOG_DBG("Battery: pin=%d mV, pack=%u mV", val_mv, (uint32_t)battery_mv);
    return (uint16_t)battery_mv;
#else
    return 0;   /* Unknown — no ADC configured */
#endif
}

/*
 * 5-slot rolling median filter. See power.h for semantics.
 * All operations run on the caller thread; the ring is only touched
 * from the main state-machine thread, so no locking.
 */
#define BAT_RING_SIZE 5
static uint16_t bat_ring[BAT_RING_SIZE];
static uint8_t  bat_ring_count;   /* 0..BAT_RING_SIZE, saturates */
static uint8_t  bat_ring_idx;

void power_battery_ring_push(uint16_t mv)
{
    if (mv == 0) {
        return;
    }
    bat_ring[bat_ring_idx] = mv;
    bat_ring_idx = (bat_ring_idx + 1) % BAT_RING_SIZE;
    if (bat_ring_count < BAT_RING_SIZE) {
        bat_ring_count++;
    }
}

uint16_t power_battery_ring_median(void)
{
    if (bat_ring_count == 0) {
        return 0;
    }
    uint16_t tmp[BAT_RING_SIZE];
    for (uint8_t i = 0; i < bat_ring_count; i++) {
        tmp[i] = bat_ring[i];
    }
    /* Insertion sort — at most BAT_RING_SIZE elements */
    for (uint8_t i = 1; i < bat_ring_count; i++) {
        uint16_t v = tmp[i];
        int j = (int)i - 1;
        while (j >= 0 && tmp[j] > v) {
            tmp[j + 1] = tmp[j];
            j--;
        }
        tmp[j + 1] = v;
    }
    return tmp[bat_ring_count / 2];
}

uint8_t power_battery_ring_count(void)
{
    return bat_ring_count;
}


bool power_hall_sensor_closed(void)
{
#if HAS_HALL
    /*
     * Hall sensor pulls the line low through 330K when magnet is
     * present (lid closed). The devicetree declares GPIO_ACTIVE_LOW,
     * so gpio_pin_get_dt() returns the logical level: 1 = active
     * (magnet present / closed), 0 = inactive (no magnet / open).
     */
    k_mutex_lock(&hall_adc_lock, K_FOREVER);
    int val = gpio_pin_get_dt(&hall_sensor);
    k_mutex_unlock(&hall_adc_lock);
    if (val < 0) {
        LOG_ERR("Hall sensor read failed: %d", val);
        return false;
    }
    return val == 1;    /* Logical active — 1 means closed */
#else
    return false;       /* Assume open if no sensor */
#endif
}

/* Last plausible lid-open battery reading, 0 = none since boot. */
static atomic_t last_open_battery_mv = ATOMIC_INIT(0);

uint16_t power_get_battery_mv_reported(void)
{
    /* hall_adc_lock is a k_mutex, so it may be taken again (recursively)
     * by power_hall_sensor_closed() and power_get_battery_mv(); holding it
     * across both keeps the lid check and the ADC read together. */
    k_mutex_lock(&hall_adc_lock, K_FOREVER);
    uint16_t mv;

    if (power_hall_sensor_closed()) {
        mv = (uint16_t)atomic_get(&last_open_battery_mv);
    } else {
        mv = power_get_battery_mv();
        if (power_battery_present(mv)) {
            atomic_set(&last_open_battery_mv, mv);
        }
    }
    k_mutex_unlock(&hall_adc_lock);
    return mv;
}

bool power_is_reed_active(void)
{
#if HAS_REED
	if (!gpio_is_ready_dt(&reed_switch)) {
		return false;
	}
	return gpio_pin_get_dt(&reed_switch) == 1;
#else
	return false;
#endif
}

void power_cancel_reed_disconnect(void)
{
#if HAS_REED
	k_work_cancel(&reed_disconnect_work);
	LOG_INF("Reed disconnect work cancelled");
#endif
}

void power_setup_wake_sources(void)
{
    LOG_INF("Configuring wake sources...");

    /* --- Reed switch interrupt --- */
#if HAS_REED
    if (gpio_is_ready_dt(&reed_switch)) {
        int ret = gpio_pin_configure_dt(&reed_switch, GPIO_INPUT | GPIO_PULL_UP);
        if (ret) {
            LOG_ERR("Reed switch config failed: %d", ret);
            return;
        }

        ret = gpio_pin_interrupt_configure_dt(&reed_switch, GPIO_INT_EDGE_TO_ACTIVE);
        if (ret) {
            LOG_ERR("Reed switch interrupt config failed: %d", ret);
            return;
        }

        gpio_init_callback(&reed_cb, reed_isr, BIT(reed_switch.pin));
        gpio_add_callback(reed_switch.port, &reed_cb);

        LOG_INF("  Reed switch: interrupt enabled");
    }
#endif

}

void power_feed_watchdog(void)
{
#if DT_NODE_EXISTS(WDT_NODE)
    if (wdt_dev && wdt_channel_id >= 0) {
        wdt_feed(wdt_dev, wdt_channel_id);
    }
#endif
}

int power_setup_watchdog(uint32_t timeout_ms)
{
#if DT_NODE_EXISTS(WDT_NODE)
    int ret;

    wdt_dev = DEVICE_DT_GET(WDT_NODE);
    if (!device_is_ready(wdt_dev)) {
        LOG_ERR("Watchdog device not ready");
        return -ENODEV;
    }

    struct wdt_timeout_cfg wdt_cfg = {
        .window = {
            .min = 0,
            .max = timeout_ms,
        },
        .callback = NULL,
        .flags = WDT_FLAG_RESET_SOC,
    };

    wdt_channel_id = wdt_install_timeout(wdt_dev, &wdt_cfg);
    if (wdt_channel_id < 0) {
        LOG_ERR("Watchdog install failed: %d", wdt_channel_id);
        return wdt_channel_id;
    }

    ret = wdt_setup(wdt_dev, WDT_OPT_PAUSE_HALTED_BY_DBG);
    if (ret) {
        LOG_ERR("Watchdog setup failed: %d", ret);
        return ret;
    }

    LOG_INF("Watchdog: %us timeout (paused in debug)", timeout_ms / 1000);
    return 0;
#else
    LOG_WRN("Watchdog: not configured");
    return -ENOTSUP;
#endif
}

bool power_woke_from_system_off(void)
{
#ifdef CONFIG_SOC_NRF52840
    return (boot_reset_reason & POWER_RESETREAS_OFF_Msk) != 0;
#else
    return false;
#endif
}

void power_system_off(void)
{
    LOG_WRN("Entering System OFF...");

    power_5v_enable(false);
    power_sd_enable(false);

    /*
     * Enter System OFF — the lowest power state on nRF52840.
     * Reed switch GPIO sense pin can wake the MCU.
     *
     * NRF_POWER->SYSTEMOFF is the hardware register.
     * Zephyr doesn't have a portable System OFF API, so we
     * use the nRF HAL directly.
     */
#ifdef CONFIG_SOC_NRF52840
    /*
     * Use nrf_gpio_cfg_sense_input() instead of nrf_gpio_cfg_sense_set()
     * to fully reconfigure pins for System OFF wake. The _sense_set()
     * variant only modifies the SENSE bits, which can conflict with
     * Zephyr's GPIOTE driver state (especially for the reed switch pin
     * which has a GPIOTE interrupt configured for runtime detection).
     * Full reconfiguration ensures the pin is in the correct state for
     * the SENSE latch regardless of prior driver activity.
     */
#if HAS_REED
    nrf_gpio_cfg_sense_input(
        NRF_GPIO_PIN_MAP(reed_switch.port == DEVICE_DT_GET(DT_NODELABEL(gpio1)) ? 1 : 0,
                          reed_switch.pin),
        NRF_GPIO_PIN_PULLUP,
        NRF_GPIO_PIN_SENSE_LOW);
#endif

    /* Clear GPIO LATCH registers — a latched DETECT from earlier in
     * the boot sequence would cause immediate wake from System OFF. */
    NRF_P0->LATCH = NRF_P0->LATCH;
    NRF_P1->LATCH = NRF_P1->LATCH;

    LOG_WRN("System OFF");
    k_sleep(K_MSEC(100));
    NRF_POWER->SYSTEMOFF = 1;
    __DSB();
    while (1) { k_sleep(K_FOREVER); }
#else
    LOG_WRN("System OFF not supported, sleeping forever");
    while (1) { k_sleep(K_FOREVER); }
#endif
}
