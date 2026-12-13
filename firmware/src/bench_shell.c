/* SPDX-License-Identifier: MIT */
/*
 * Fluxbot - bench shell commands (debug builds only)
 *
 * Per-peripheral exercise commands for hardware isolation testing, served
 * over the RTT shell backend and driven from WSL by tools/shellcmd.sh.
 * Runs in the shell thread, so storage-thread ops (mount/unmount) and
 * sleeping calls behave exactly as at their production call sites — the
 * things a bare gdb `call` cannot safely do.
 *
 * Compiled only under CONFIG_FLUXBOT_BENCH_SHELL (debug-shell.conf).
 *
 * Bench discipline: exercise while the device sits in IDLE. These commands
 * share hardware with the state machine; a cycle start or reed event
 * mid-exercise will interleave with yours.
 */
#include <zephyr/kernel.h>
#include <zephyr/shell/shell.h>
#include <zephyr/sys/crc.h>
#include <zephyr/sys/byteorder.h>
#include <hal/nrf_power.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>

#include "power.h"
#include "rtc.h"
#include "sensors.h"
#include "servo.h"
#include "storage.h"
#include "alarm.h"
#include "cycle.h"
#include "config.h"
#include "co2_sensor.h"
#include "app_event.h"
#include "ble_service.h"

/* main.c config plumbing — same extern pattern storage.c uses */
extern struct fluxbot_config *main_get_config(void);
extern int main_on_config_changed(void);
extern int main_set_unit_geometry(uint8_t field, uint16_t value);

static int parse_onoff(const struct shell *sh, const char *arg, bool *out)
{
	if (strcmp(arg, "on") == 0) {
		*out = true;
		return 0;
	}
	if (strcmp(arg, "off") == 0) {
		*out = false;
		return 0;
	}
	shell_error(sh, "expected 'on' or 'off', got '%s'", arg);
	return -EINVAL;
}

static int cmd_probe(const struct shell *sh, size_t argc, char **argv)
{
	ARG_UNUSED(argc);
	ARG_UNUSED(argv);
	shell_print(sh, "RTC     : %s (time %s, ts=%lld)",
		    rtc_present() ? "present" : "MISSING",
		    rtc_time_valid() ? "valid" : "INVALID",
		    (long long)rtc_get_timestamp());
	shell_print(sh, "BME280  : %s",
		    sensors_bme280_present() ? "present" : "MISSING");
	shell_print(sh, "CO2 (%s): %s", co2_sensor_name(),
		    sensors_co2_present() ? "present" : "MISSING");
	shell_print(sh, "hall    : lid %s",
		    power_hall_sensor_closed() ? "CLOSED" : "open");
	shell_print(sh, "reed    : %s",
		    power_is_reed_active() ? "ACTIVE" : "inactive");
	return 0;
}

static int cmd_env(const struct shell *sh, size_t argc, char **argv)
{
	ARG_UNUSED(argc);
	ARG_UNUSED(argv);
	uint16_t co2 = 0, hum = 0, pres = 0;
	int16_t temp = 0;
	uint8_t flags = 0;
	int rc = sensors_read_single(&co2, &temp, &hum, &pres, &flags);

	shell_print(sh, "rc=%d flags=0x%02x", rc, flags);
	/* raw fixed-point units, same encoding as sample_record */
	shell_print(sh, "CO2=%u ppm  T=%d (x0.01 C)  RH=%u (x0.01 %%)  P=%u (x0.1 hPa)",
		    co2, temp, hum, pres);
	return rc;
}

static int cmd_co2(const struct shell *sh, size_t argc, char **argv)
{
	ARG_UNUSED(argc);
	ARG_UNUSED(argv);
	struct co2_reading r = {0};
	int rc = co2_sensor_measure(&r);

	shell_print(sh, "rc=%d valid=%u co2=%u ppm", rc, (unsigned)r.valid, r.co2_ppm);
	return rc;
}

static int cmd_battery(const struct shell *sh, size_t argc, char **argv)
{
	ARG_UNUSED(argc);
	ARG_UNUSED(argv);
	bool closed = power_hall_sensor_closed();

	shell_print(sh, "lid: %s", closed ? "CLOSED (live read INVALID, shared D2)" : "open");
	shell_print(sh, "live: %u mV%s", power_get_battery_mv(),
		    closed ? "  <- ignore" : "");
	shell_print(sh, "ring median: %u mV (n=%u)",
		    power_battery_ring_median(), power_battery_ring_count());
	return 0;
}

static int cmd_rail_5v(const struct shell *sh, size_t argc, char **argv)
{
	ARG_UNUSED(argc);
	bool en;

	if (parse_onoff(sh, argv[1], &en)) {
		return -EINVAL;
	}
	power_5v_enable(en);
	shell_print(sh, "5V rail: %s", en ? "on" : "off");
	return 0;
}

static int cmd_sd_power(const struct shell *sh, size_t argc, char **argv)
{
	ARG_UNUSED(argc);
	bool en;

	if (parse_onoff(sh, argv[1], &en)) {
		return -EINVAL;
	}
	if (!en) {
		shell_warn(sh, "cutting SD power under a live mount corrupts mount state");
	}
	power_sd_enable(en);
	shell_print(sh, "SD power: %s", en ? "on" : "off");
	return 0;
}

/* Queue STORAGE_OP_FLUSH (drain the RAM ring to the card), as main does on
 * shutdown and after a card swap. */
static int cmd_sd_flush(const struct shell *sh, size_t argc, char **argv)
{
	ARG_UNUSED(argc);
	ARG_UNUSED(argv);
	shell_print(sh, "before: cycles on card %u, buffered in RAM %u",
		    storage_get_cycle_count(), storage_get_buffered_count());
	int rc = storage_flush();

	shell_print(sh, "flush rc=%d; after: cycles on card %u, buffered in RAM %u", rc,
		    storage_get_cycle_count(), storage_get_buffered_count());
	return 0;
}

static int cmd_sd_test(const struct shell *sh, size_t argc, char **argv)
{
	ARG_UNUSED(argc);
	ARG_UNUSED(argv);
	int rc = storage_mount();

	shell_print(sh, "mount: %d%s", rc, rc ? " (FAIL)" : "");
	if (rc == 0) {
		shell_print(sh, "cycles on card: %u, buffered in RAM: %u",
			    storage_get_cycle_count(), storage_get_buffered_count());
		rc = storage_unmount();
		shell_print(sh, "unmount: %d", rc);
	}
	return rc;
}

/*
 * Raw sector access for recovering data the filesystem no longer points
 * at. Nothing is mounted and nothing is written. 'raw' leaves the sectors
 * in raw_buf for a gdb 'dump binary memory' at the printed address; 'scan'
 * lists every sector that starts with the data file magic "FLUX".
 */
#define RAW_BUF_SECTORS 8 /* 4 KB: the bench image has little RAM to spare */
static uint8_t raw_buf[RAW_BUF_SECTORS * 512] __aligned(4);

static int cmd_sd_raw(const struct shell *sh, size_t argc, char **argv)
{
	uint32_t lba = strtoul(argv[1], NULL, 0);
	uint32_t n = (argc > 2) ? strtoul(argv[2], NULL, 0) : 1;

	if (n < 1 || n > RAW_BUF_SECTORS) {
		shell_error(sh, "n must be 1..%d", RAW_BUF_SECTORS);
		return -EINVAL;
	}
	int rc = storage_bench_raw_begin();

	if (rc == 0) {
		rc = storage_bench_raw_read(raw_buf, lba, n);
		storage_bench_raw_end();
	}
	shell_print(sh, "raw lba=%u n=%u rc=%d buf=0x%08x crc32=0x%08x", lba, n, rc,
		    (uint32_t)raw_buf, rc ? 0 : crc32_ieee(raw_buf, n * 512));
	return rc;
}

static int cmd_sd_scan(const struct shell *sh, size_t argc, char **argv)
{
	uint32_t lba = strtoul(argv[1], NULL, 0);
	uint32_t end = lba + strtoul(argv[2], NULL, 0);
	uint32_t hits = 0;
	int rc = storage_bench_raw_begin();

	if (rc) {
		shell_error(sh, "raw begin: %d", rc);
		return rc;
	}
	while (lba < end) {
		uint32_t n = MIN(end - lba, RAW_BUF_SECTORS);

		rc = storage_bench_raw_read(raw_buf, lba, n);
		if (rc) {
			shell_error(sh, "read lba=%u: %d", lba, rc);
			break;
		}
		for (uint32_t i = 0; i < n; i++) {
			const uint8_t *s = &raw_buf[i * 512];

			if (memcmp(s, "FLUX", 4) == 0) {
				uint32_t w[4];

				memcpy(w, s, sizeof(w));
				shell_print(sh, "FLUX at lba %u: %08x %08x %08x %08x",
					    lba + i, w[0], w[1], w[2], w[3]);
				hits++;
			}
		}
		lba += n;
	}
	storage_bench_raw_end();
	shell_print(sh, "scan done at lba %u, %u hits, rc=%d", lba, hits, rc);
	return rc;
}

/*
 * Plain refcounted mount/unmount wrappers so a mount can be HELD across
 * other commands — e.g. 'flux sd mount' then 'flux sd verifyoff' proves
 * storage_verify_power_off() honestly FAILs while mounted. Every
 * mount must be balanced by exactly one unmount or SD power stays on.
 */
static int cmd_sd_mount(const struct shell *sh, size_t argc, char **argv)
{
	ARG_UNUSED(argc);
	ARG_UNUSED(argv);
	int rc = storage_mount();

	shell_print(sh, "storage_mount rc=%d (refcounted — balance with 'flux sd unmount')", rc);
	return rc;
}

static int cmd_sd_unmount(const struct shell *sh, size_t argc, char **argv)
{
	ARG_UNUSED(argc);
	ARG_UNUSED(argv);
	int rc = storage_unmount();

	shell_print(sh, "storage_unmount rc=%d", rc);
	return rc;
}

/*
 * Delete fluxbot.dat and recreate a fresh file + empty index, all inside one
 * refcounted mount (storage_bench_rmdata, storage.c — it also resets the
 * disappeared-file compromise latch that would otherwise trip). Destroys
 * every cycle on the card; config.txt is untouched.
 */
static int cmd_sd_rmdata(const struct shell *sh, size_t argc, char **argv)
{
	ARG_UNUSED(argc);
	ARG_UNUSED(argv);
	int rc = storage_bench_rmdata();

	if (rc) {
		shell_error(sh, "rmdata rc=%d (FAIL) — fluxbot.dat NOT removed cleanly", rc);
		return rc;
	}
	shell_print(sh, "rmdata rc=0 — fluxbot.dat removed, fresh file + empty index recreated");
	return 0;
}

/* Data-file faults: leave the card as a lost or damaged data file would, for the
 * next boot to find. Reset afterwards. */
static int cmd_sd_rm(const struct shell *sh, size_t argc, char **argv)
{
	ARG_UNUSED(argc);
	ARG_UNUSED(argv);
	int rc = storage_bench_rm();

	shell_print(sh, "rm rc=%d — fluxbot.dat %s; reset to test the next boot",
		    rc, rc ? "NOT removed" : "removed, marker kept");
	return rc;
}

static int cmd_sd_corrupt_hdr(const struct shell *sh, size_t argc, char **argv)
{
	ARG_UNUSED(argc);
	ARG_UNUSED(argv);
	int rc = storage_bench_corrupt_header();

	shell_print(sh, "corrupt-hdr rc=%d — header magic %s; reset to test the next boot",
		    rc, rc ? "NOT changed" : "set to 0xDEADBEEF");
	return rc;
}

static int cmd_sd_retime_hdr(const struct shell *sh, size_t argc, char **argv)
{
	ARG_UNUSED(argc);
	ARG_UNUSED(argv);
	uint32_t ts = 0;
	int rc = storage_bench_retime_header(&ts);

	if (rc) {
		shell_error(sh, "retime-hdr rc=%d — header NOT changed", rc);
	} else {
		shell_print(sh, "retime-hdr: created_timestamp now %u — the next "
			    "storage op sees a swapped card", ts);
	}
	return rc;
}

/* One-time v2 -> v3 conversion of this unit's own data file. Run in IDLE
 * with no link up; the next IDLE index retry adopts the converted file. */
static int cmd_sd_convert_v3(const struct shell *sh, size_t argc, char **argv)
{
	ARG_UNUSED(argc);
	ARG_UNUSED(argv);
	uint32_t bytes = 0;

	if (ble_service_is_connected()) {
		shell_error(sh, "convert-v3: refused with a BLE link up");
		return -EBUSY;
	}
	int rc = storage_bench_convert_v3(&bytes);

	if (rc == -EALREADY) {
		shell_print(sh, "convert-v3: fluxbot.dat is already v3, nothing done");
	} else if (rc) {
		shell_error(sh, "convert-v3 rc=%d: original left as fluxbot.dat (see RTT)", rc);
	} else {
		shell_print(sh, "convert-v3: done, %u record bytes copied and compared; "
			    "original kept as V2BAKnnn.DAT (see RTT). The next IDLE "
			    "entry adopts the v3 file (or reset).", bytes);
	}
	return rc;
}

/* Fresh FAT volume on the card. Needed when a host formatted it exFAT/NTFS
 * (Windows default above 32 GB), which mounts -19 here. Erases the card. */
static int cmd_sd_mkfs(const struct shell *sh, size_t argc, char **argv)
{
	ARG_UNUSED(argc);
	ARG_UNUSED(argv);
	int rc = storage_bench_mkfs();

	shell_print(sh, "mkfs rc=%d — card %s", rc,
		    rc ? "NOT formatted" : "formatted FAT; 'flux sd test' should mount now");
	return rc;
}

static int cmd_alarm_show(const struct shell *sh, size_t argc, char **argv)
{
	ARG_UNUSED(argc);
	ARG_UNUSED(argv);
	uint32_t ts, hash;
	bool marker = alarm_marker_get(&ts, &hash);

	shell_print(sh, "alarm flags=0x%02x lost_cycles=%u first_ts=%u",
		    alarm_flags(), alarm_lost_cycles(), alarm_first_ts());
	if (marker) {
		shell_print(sh, "marker created_ts=%u id_hash=0x%08x", ts, hash);
	} else {
		shell_print(sh, "marker none");
	}
	return 0;
}

static int cmd_alarm_ack(const struct shell *sh, size_t argc, char **argv)
{
	ARG_UNUSED(argc);
	ARG_UNUSED(argv);
	alarm_ack();
	shell_print(sh, "alarm acked: flags=0x%02x", alarm_flags());
	return 0;
}

static int cmd_sd_verifyoff(const struct shell *sh, size_t argc, char **argv)
{
	ARG_UNUSED(argc);
	ARG_UNUSED(argv);
	bool ok = storage_verify_power_off();

	shell_print(sh, "sd_power_off_ok=%u (1 = P-FET really cuts power)", (unsigned)ok);
	return ok ? 0 : -EIO;
}

static int cmd_servo_hold(const struct shell *sh, size_t argc, char **argv)
{
	ARG_UNUSED(argc);
	bool en;

	if (parse_onoff(sh, argv[1], &en)) {
		return -EINVAL;
	}
	int rc = servo_hold_enable(en);

	shell_print(sh, "servo_hold_enable(%u) rc=%d", (unsigned)en, rc);
	return rc;
}

static int cmd_servo_pos(const struct shell *sh, size_t argc, char **argv)
{
	ARG_UNUSED(argc);
	unsigned long us = strtoul(argv[1], NULL, 10);

	if (us < 200 || us > 3000) {
		shell_error(sh, "pulse width must be in [200,3000] us");
		return -EINVAL;
	}
	int rc = servo_set_position((uint16_t)us);

	shell_print(sh, "servo_set_position(%lu) rc=%d (-13 = hold not enabled)", us, rc);
	return rc;
}

static int cmd_servo_open(const struct shell *sh, size_t argc, char **argv)
{
	ARG_UNUSED(argc);
	ARG_UNUSED(argv);
	int rc = servo_lid_open();

	shell_print(sh, "servo_lid_open rc=%d (rail+verify+retries handled inside)", rc);
	return rc;
}

static int cmd_servo_close(const struct shell *sh, size_t argc, char **argv)
{
	ARG_UNUSED(argc);
	ARG_UNUSED(argv);
	int rc = servo_lid_close();

	shell_print(sh, "servo_lid_close rc=%d (rail+verify+retries handled inside)", rc);
	return rc;
}

/*
 * Dump the per-cycle battery series (and header metadata) as CSV over the RTT
 * shell, walking the on-disk cycle index via the tested storage_read_cycle
 * path. Battery drain analysis: each v4 cycle record carries battery_mv, so
 *   flux dump | regress battery_mv vs timestamp
 * gives a mV/h slope without pulling the SD card or a BLE download.
 *
 * Usage: flux dump [start] [count]   (1-based; defaults to the whole card)
 * Page it from the host (e.g. count=50) so a slow RTT drain can't drop lines.
 *
 * Debug-only (bench shell). Reads the full record for a CRC check but only
 * prints header fields — the static buffer avoids a big shell-thread stack.
 */
static uint8_t dump_buf[CYCLE_RECORD_SIZE];

static int cmd_dump(const struct shell *sh, size_t argc, char **argv)
{
	uint32_t total = storage_get_cycle_count();
	uint32_t start = (argc >= 2) ? strtoul(argv[1], NULL, 10) : 1;
	uint32_t count = (argc >= 3) ? strtoul(argv[2], NULL, 10) : total;

	if (start < 1) {
		start = 1;
	}
	uint64_t end = (uint64_t)start + count;
	if (end > (uint64_t)total + 1) {
		end = (uint64_t)total + 1;
	}

	/* One mount for the whole page — storage_read_cycle's mount is refcounted,
	 * so this keeps the card up instead of power-cycling the FET per record. */
	int mret = storage_mount();
	if (mret) {
		shell_error(sh, "mount failed %d", mret);
		return mret;
	}

	shell_print(sh, "idx,ts,battery_mv,status,ext,baseline,burst,crc");
	for (uint32_t n = start; n < end; n++) {
		uint16_t len = 0;
		int rc = storage_read_cycle(n, dump_buf, sizeof(dump_buf), &len);

		if (rc || len < CYCLE_HEADER_SIZE_V2 + CYCLE_FOOTER_SIZE) {
			shell_print(sh, "%u,ERR,rc=%d,len=%u", n, rc, len);
			continue;
		}

		uint32_t ts = dump_buf[0] | (dump_buf[1] << 8) |
			      (dump_buf[2] << 16) | ((uint32_t)dump_buf[3] << 24);
		uint16_t baseline = dump_buf[4] | (dump_buf[5] << 8);
		uint16_t burst    = dump_buf[6] | (dump_buf[7] << 8);
		uint8_t status    = dump_buf[8];
		uint8_t ext       = dump_buf[9];
		uint16_t batt     = 0;

		if ((ext & CYCLE_EXT_FLAG_V4) && len >= CYCLE_HEADER_SIZE_V4) {
			batt = dump_buf[11] | (dump_buf[12] << 8);
		}

		uint32_t stored = dump_buf[len - 4] | (dump_buf[len - 3] << 8) |
				  (dump_buf[len - 2] << 16) |
				  ((uint32_t)dump_buf[len - 1] << 24);
		uint32_t calc = crc32_ieee(dump_buf, len - CYCLE_FOOTER_SIZE);

		shell_print(sh, "%u,%u,%u,0x%02x,0x%02x,%u,%u,%d",
			    n, ts, batt, status, ext, baseline, burst,
			    stored == calc ? 1 : 0);
	}
	shell_print(sh, "dump done: %u..%llu of %u", start, end - 1, total);

	storage_unmount();
	return 0;
}

/*
 * Dump every sample of ONE cycle record as CSV (baseline then burst), for
 * checking gap-marker backfill (flags 0x08 BLE gap, 0x20 reset gap)
 * without a phone. Same storage_read_cycle path and dump_buf as
 * cmd_dump. A full 500-sample record is ~500 lines — at bench schedules
 * (tens of samples) the RTT drain keeps up; for big records use the host
 * to capture, not eyeball.
 *
 * Usage: flux dump samples <idx>   (1-based cycle index, as in flux dump)
 */
static int cmd_dump_samples(const struct shell *sh, size_t argc, char **argv)
{
	ARG_UNUSED(argc);
	uint32_t idx = strtoul(argv[1], NULL, 10);
	uint16_t len = 0;
	int rc = storage_read_cycle(idx, dump_buf, sizeof(dump_buf), &len);

	if (rc) {
		shell_error(sh, "read cycle %u failed: %d", idx, rc);
		return rc;
	}

	/* Header size by version flag, same dispatch as storage.c */
	uint32_t hdr_size;
	if (dump_buf[9] & CYCLE_EXT_FLAG_V4) {
		hdr_size = CYCLE_HEADER_SIZE_V4;
	} else if (dump_buf[9] & CYCLE_EXT_FLAG_V3) {
		hdr_size = CYCLE_HEADER_SIZE_V3;
	} else {
		hdr_size = CYCLE_HEADER_SIZE_V2;
	}

	uint16_t baseline = dump_buf[4] | (dump_buf[5] << 8);
	uint16_t burst    = dump_buf[6] | (dump_buf[7] << 8);
	uint32_t expected = hdr_size +
			    ((uint32_t)baseline + burst) * SAMPLE_RECORD_SIZE +
			    CYCLE_FOOTER_SIZE;

	if (len != expected) {
		shell_error(sh, "record length %u != expected %u (baseline=%u burst=%u)",
			    len, expected, baseline, burst);
		return -EINVAL;
	}

	shell_print(sh, "phase,slot,ts,co2,temp,hum,pres,flags");
	const uint8_t *p = &dump_buf[hdr_size];
	for (uint32_t i = 0; i < (uint32_t)baseline + burst; i++, p += SAMPLE_RECORD_SIZE) {
		uint32_t ts   = p[0] | (p[1] << 8) | (p[2] << 16) | ((uint32_t)p[3] << 24);
		uint16_t co2  = p[4] | (p[5] << 8);
		int16_t  temp = (int16_t)(p[6] | (p[7] << 8));
		uint16_t hum  = p[8] | (p[9] << 8);
		uint16_t pres = p[10] | (p[11] << 8);

		shell_print(sh, "%s,%u,%u,%u,%d,%u,%u,0x%02x",
			    (i < baseline) ? "baseline" : "burst",
			    (i < baseline) ? i : i - baseline,
			    ts, co2, temp, hum, pres, p[12]);
	}
	shell_print(sh, "samples done: cycle %u, %u baseline + %u burst", idx, baseline, burst);
	return 0;
}

/*
 * Post EVENT_REED_SWITCH from the shell thread — a synthetic magnet swipe that
 * drives the state machine into BLE mode. Runs in a real thread context, so it
 * is safe in exactly the way a bare gdb `call main_post_event()` is not (an
 * inferior call clobbers the halted thread's regs/stack and HardFaults).
 */
static int cmd_reed(const struct shell *sh, size_t argc, char **argv)
{
	ARG_UNUSED(argc);
	ARG_UNUSED(argv);
	main_post_event(EVENT_REED_SWITCH);
	shell_print(sh, "posted EVENT_REED_SWITCH — entering BLE mode");
	return 0;
}

/* Same call the BLE Time Sync write (0x000A) makes, for a bench without the
 * app: 'flux rtc set <unix_ts>' / 'flux rtc show'. */
static int cmd_rtc_set(const struct shell *sh, size_t argc, char **argv)
{
	ARG_UNUSED(argc);
	char *end;
	unsigned long ts = strtoul(argv[1], &end, 10);

	if (end == argv[1] || *end != '\0' || ts < 1704067200UL) {
		shell_error(sh, "need a unix timestamp >= 1704067200 (2024-01-01)");
		return -EINVAL;
	}
	int rc = rtc_set_time((int64_t)ts);

	shell_print(sh, "rtc set rc=%d; now reads %lld (valid=%u)", rc,
		    (long long)rtc_get_timestamp(), (unsigned)rtc_time_valid());
	return rc;
}

static int cmd_rtc_show(const struct shell *sh, size_t argc, char **argv)
{
	ARG_UNUSED(argc);
	ARG_UNUSED(argv);
	shell_print(sh, "rtc %lld (valid=%u, present=%u)", (long long)rtc_get_timestamp(),
		    (unsigned)rtc_time_valid(), (unsigned)rtc_present());
	return 0;
}

/*
 * One-shot fault injections for bench-verifying the storage and config
 * error paths (mount failure, config read error, torn write).
 * Each arms a flag that the production-path code (storage.c / config.c)
 * checks under CONFIG_FLUXBOT_BENCH_SHELL and clears when it fires — the
 * fire point logs a "BENCH-INJECT ... fired" line on RTT channel 0.
 *
 * config-read-err must survive a reboot (config is only loaded at boot),
 * so it is armed in GPREGRET2 rather than RAM. GPREGRET2 survives
 * soft/system reset but NOT a power-cycle — reboot via reset.
 */
static int cmd_inject_mount_fail(const struct shell *sh, size_t argc, char **argv)
{
	ARG_UNUSED(argc);
	ARG_UNUSED(argv);
	storage_inject_mount_fail = true;
	shell_print(sh, "mount-fail ARMED (one-shot): next mount_sd() does real card init,");
	shell_print(sh, "then fails at the fs_mount step and runs sd_abort_mount()");
	return 0;
}

static int cmd_inject_config_read_err(const struct shell *sh, size_t argc, char **argv)
{
	ARG_UNUSED(argc);
	ARG_UNUSED(argv);
	nrf_power_gpregret_set(NRF_POWER, 1, CONFIG_INJECT_READ_ERR_MAGIC);
	shell_print(sh, "config-read-err ARMED in GPREGRET2 (one-shot): next boot's");
	shell_print(sh, "config_load() fails -EIO, config.txt untouched.");
	shell_print(sh, "Reboot via reset — a power-cycle clears GPREGRET2 and disarms.");
	return 0;
}

static int cmd_inject_torn_write(const struct shell *sh, size_t argc, char **argv)
{
	ARG_UNUSED(argc);
	ARG_UNUSED(argv);
	storage_inject_torn_write = true;
	shell_print(sh, "torn-write ARMED (one-shot): next cycle write leaves half the");
	shell_print(sh, "record on disk and fails its rollback truncate.");
	shell_print(sh, "WARNING: deliberately corrupts the data file tail — sequence LAST.");
	return 0;
}

static int cmd_inject_gpregret2(const struct shell *sh, uint32_t magic,
				const char *name, const char *what)
{
	nrf_power_gpregret_set(NRF_POWER, 1, magic);
	shell_print(sh, "%s ARMED in GPREGRET2 (one-shot): %s.", name, what);
	shell_print(sh, "Reboot via reset — a power-cycle clears GPREGRET2 and disarms.");
	return 0;
}

static int cmd_inject_config_midread_err(const struct shell *sh, size_t argc, char **argv)
{
	ARG_UNUSED(argc);
	ARG_UNUSED(argv);
	return cmd_inject_gpregret2(sh, CONFIG_INJECT_MIDREAD_ERR_MAGIC,
				    "config-midread-err",
				    "next boot's config.txt read fails after line 1");
}

static int cmd_inject_header_read_err(const struct shell *sh, size_t argc, char **argv)
{
	ARG_UNUSED(argc);
	ARG_UNUSED(argv);
	return cmd_inject_gpregret2(sh, STORAGE_INJECT_HDR_READ_ERR_MAGIC,
				    "header-read-err",
				    "next boot's data-file header read fails");
}

static int cmd_inject_index_read_err(const struct shell *sh, size_t argc, char **argv)
{
	ARG_UNUSED(argc);
	ARG_UNUSED(argv);
	return cmd_inject_gpregret2(sh, STORAGE_INJECT_INDEX_READ_ERR_MAGIC,
				    "index-read-err",
				    "next boot's index scan read fails at record 4");
}

static int cmd_inject_verify_fail(const struct shell *sh, size_t argc, char **argv)
{
	ARG_UNUSED(argc);
	ARG_UNUSED(argv);
	storage_inject_verify_fail = true;
	shell_print(sh, "verify-fail ARMED (one-shot): next cycle write's read-back");
	shell_print(sh, "is treated as a CRC mismatch (record kept in RAM, rewritten).");
	return 0;
}

static int cmd_inject_boot_mount_fail(const struct shell *sh, size_t argc, char **argv)
{
	unsigned long n = strtoul(argv[1], NULL, 10);

	if (n < 1 || n > 15) {
		shell_error(sh, "n must be 1..15");
		return -EINVAL;
	}
	nrf_power_gpregret_set(NRF_POWER, 1, CONFIG_INJECT_BOOT_MOUNT_FAIL_TAG | n);
	shell_print(sh, "boot-mount-fail ARMED in GPREGRET2: the first %lu mount_sd() calls", n);
	shell_print(sh, "after the next reset fail at the fs_mount step (2 = both boot loads).");
	shell_print(sh, "Reboot via reset — a power-cycle clears GPREGRET2 and disarms.");
	return 0;
}

static int cmd_inject_refuse_file(const struct shell *sh, size_t argc, char **argv)
{
	ARG_UNUSED(argc);
	if (strcmp(argv[1], "on") == 0) {
		storage_inject_refuse_file = true;
		shell_print(sh, "refuse-file ON (until 'off' or reset): this unit's own v3");
		shell_print(sh, "file is refused as foreign; cycles stay in the RAM ring.");
	} else if (strcmp(argv[1], "off") == 0) {
		storage_inject_refuse_file = false;
		shell_print(sh, "refuse-file off: the next storage op adopts the file again");
	} else {
		shell_error(sh, "usage: flux inject refuse-file on|off");
		return -EINVAL;
	}
	return 0;
}

static int cmd_inject_newfile_slow(const struct shell *sh, size_t argc, char **argv)
{
	ARG_UNUSED(argc);
	if (strcmp(argv[1], "before") == 0) {
		storage_inject_new_file_slow = STORAGE_INJECT_SLOW_BEFORE_COMMIT;
		shell_print(sh, "newfile-slow ARMED (one-shot): 12 s stall before the commit;");
		shell_print(sh, "expect ATT 0x0E after 8-9 s and no new file.");
	} else if (strcmp(argv[1], "after") == 0) {
		storage_inject_new_file_slow = STORAGE_INJECT_SLOW_AFTER_COMMIT;
		shell_print(sh, "newfile-slow ARMED (one-shot): 16 s stall after the commit;");
		shell_print(sh, "expect ATT 0x0E after 12-13 s, then the new file a few s later.");
	} else {
		shell_error(sh, "usage: flux inject newfile-slow before|after");
		return -EINVAL;
	}
	return 0;
}

static int cmd_inject_status(const struct shell *sh, size_t argc, char **argv)
{
	ARG_UNUSED(argc);
	ARG_UNUSED(argv);
	uint32_t gpregret2 = nrf_power_gpregret_get(NRF_POWER, 1);

	shell_print(sh, "mount-fail     : %s",
		    storage_inject_mount_fail ? "ARMED" : "disarmed");
	shell_print(sh, "torn-write     : %s",
		    storage_inject_torn_write ? "ARMED" : "disarmed");
	shell_print(sh, "verify-fail    : %s",
		    storage_inject_verify_fail ? "ARMED" : "disarmed");
	shell_print(sh, "refuse-file    : %s",
		    storage_inject_refuse_file ? "ON" : "off");
	shell_print(sh, "newfile-slow   : %s",
		    storage_inject_new_file_slow ? "ARMED" : "disarmed");
	shell_print(sh, "gpregret2 one-shots: config-midread-err %s, header-read-err %s, "
		    "index-read-err %s",
		    gpregret2 == CONFIG_INJECT_MIDREAD_ERR_MAGIC ? "ARMED" : "off",
		    gpregret2 == STORAGE_INJECT_HDR_READ_ERR_MAGIC ? "ARMED" : "off",
		    gpregret2 == STORAGE_INJECT_INDEX_READ_ERR_MAGIC ? "ARMED" : "off");
	shell_print(sh, "config-read-err: %s (GPREGRET2=0x%02x)",
		    gpregret2 == CONFIG_INJECT_READ_ERR_MAGIC ? "ARMED" : "disarmed",
		    gpregret2);
	if ((gpregret2 & CONFIG_INJECT_BOOT_MOUNT_FAIL_MASK) == CONFIG_INJECT_BOOT_MOUNT_FAIL_TAG) {
		shell_print(sh, "boot-mount-fail: ARMED (%u left)",
			    (unsigned)(gpregret2 & ~CONFIG_INJECT_BOOT_MOUNT_FAIL_MASK));
	} else {
		shell_print(sh, "boot-mount-fail: disarmed");
	}
	shell_print(sh, "(disarmed = never armed, or already fired — see the "
		    "BENCH-INJECT log line)");
	return 0;
}

/*
 * Set a numeric config field through the SAME path as a BLE config write:
 * poke the live config struct, then main_on_config_changed() — per-field
 * validate/clamp, cross-field invariants (restores the last-good config on
 * failure), persist via the storage thread, servo reload. The BLE GATT
 * write handlers also run off-main (Bluetooth RX thread), so calling it
 * from the shell thread exercises the same concurrency shape.
 *
 * Usage: flux config set <field> <value>
 */
struct cfg_num_field {
	const char *name;
	uint16_t offset;        /* offsetof within struct fluxbot_config */
	uint8_t size;           /* field width in bytes: 1 or 2 */
};

static const struct cfg_num_field cfg_num_fields[] = {
	{ "wake_interval_min",      offsetof(struct fluxbot_config, wake_interval_min),      2 },
	{ "cycle_offset_min",       offsetof(struct fluxbot_config, cycle_offset_min),       2 },
	{ "baseline_duration_min",  offsetof(struct fluxbot_config, baseline_duration_min),  2 },
	{ "baseline_interval_sec",  offsetof(struct fluxbot_config, baseline_interval_sec),  2 },
	{ "burst_duration_min",     offsetof(struct fluxbot_config, burst_duration_min),     2 },
	{ "burst_interval_sec",     offsetof(struct fluxbot_config, burst_interval_sec),     2 },
	{ "start_mode",             offsetof(struct fluxbot_config, start_mode),             1 },
	{ "live_readings_interval_sec",
	  offsetof(struct fluxbot_config, live_readings_interval_sec), 2 },
	{ "idle_timeout_sec",       offsetof(struct fluxbot_config, idle_timeout_sec),       2 },
	{ "servo_open_us",          offsetof(struct fluxbot_config, servo_open_us),          2 },
	{ "servo_closed_us",        offsetof(struct fluxbot_config, servo_closed_us),        2 },
};

static uint16_t cfg_field_read(const struct fluxbot_config *cfg,
			       const struct cfg_num_field *f)
{
	const uint8_t *p = (const uint8_t *)cfg + f->offset;
	uint16_t v;

	if (f->size == 1) {
		return *p;
	}
	memcpy(&v, p, sizeof(v));
	return v;
}

static int cmd_config_set(const struct shell *sh, size_t argc, char **argv)
{
	ARG_UNUSED(argc);
	const struct cfg_num_field *f = NULL;

	for (size_t i = 0; i < ARRAY_SIZE(cfg_num_fields); i++) {
		if (strcmp(argv[1], cfg_num_fields[i].name) == 0) {
			f = &cfg_num_fields[i];
			break;
		}
	}
	if (!f) {
		shell_error(sh, "unknown field '%s'; supported:", argv[1]);
		for (size_t i = 0; i < ARRAY_SIZE(cfg_num_fields); i++) {
			shell_print(sh, "  %s", cfg_num_fields[i].name);
		}
		return -EINVAL;
	}

	char *end;
	unsigned long v = strtoul(argv[2], &end, 10);
	unsigned long max = (f->size == 1) ? UINT8_MAX : UINT16_MAX;

	if (end == argv[2] || *end != '\0' || v > max) {
		shell_error(sh, "value '%s' not a number in [0,%lu]", argv[2], max);
		return -EINVAL;
	}

	struct fluxbot_config *cfg = main_get_config();
	uint16_t old = cfg_field_read(cfg, f);
	uint8_t *p = (uint8_t *)cfg + f->offset;

	if (f->size == 1) {
		*p = (uint8_t)v;
	} else {
		uint16_t v16 = (uint16_t)v;
		memcpy(p, &v16, sizeof(v16));
	}

	int rc = main_on_config_changed();
	uint16_t now = cfg_field_read(cfg, f);

	if (rc) {
		if (rc == -EROFS) {
			shell_error(sh, "%s: %u rejected: config never loaded from SD, "
				    "saves disabled (-EROFS)", f->name, (unsigned)v);
		} else if (rc == -ESTALE) {
			shell_error(sh, "%s: %u rejected: card swapped, reload pending "
				    "(-ESTALE), restored to %u", f->name, (unsigned)v, now);
		} else if (rc == -EIO) {
			shell_error(sh, "%s: %u rejected: SD save failed (-EIO), "
				    "restored to %u", f->name, (unsigned)v, now);
		} else {
			shell_error(sh, "%s: %u REJECTED (cross-field invariants, rc=%d) — "
				    "restored to %u, file untouched", f->name, (unsigned)v, rc, now);
		}
		return rc;
	}
	shell_print(sh, "%s: %u -> %u%s (persisted to config.txt via storage thread; "
		    "watch RTT ch0 for 'Config saved' vs a write error — the BLE "
		    "path likewise discards the save rc)",
		    f->name, old, now, (now != (uint16_t)v) ? " [CLAMPED]" : "");
	return 0;
}

static const char *const geometry_source_name[] = {
	"not set (compiled default)", "file default", "unit's own",
};

static int cmd_geom_show(const struct shell *sh, size_t argc, char **argv)
{
	struct fluxbot_config *cfg = main_get_config();
	struct chamber_geometry geo;
	uint16_t own_vol, own_area;
	uint8_t set;
	uint32_t hash, since;
	uint8_t sflags;

	config_effective_geometry(cfg, &geo);
	unit_geometry_get(&own_vol, &own_area, &set);
	shell_print(sh, "effective: %u mL, %u cm2, source %u = %s", geo.volume_ml,
		    geo.area_cm2, geo.source, geometry_source_name[geo.source]);
	shell_print(sh, "unit's own (flux/unit): volume %s%u, area %s%u",
		    (set & UNIT_GEOM_VOLUME) ? "" : "unset ", own_vol,
		    (set & UNIT_GEOM_AREA) ? "" : "unset ", own_area);
	shell_print(sh, "config.txt default: volume %s%u, area %s%u",
		    (cfg->geometry_in_file & GEOMETRY_IN_FILE_VOLUME) ? "" : "absent ",
		    cfg->chamber_volume_ml,
		    (cfg->geometry_in_file & GEOMETRY_IN_FILE_AREA) ? "" : "absent ",
		    cfg->chamber_area_cm2);
	if (alarm_smark_get(&hash, &since, &sflags)) {
		shell_print(sh, "marker 0x%08x since %u flags 0x%02x (hash now 0x%08x)",
			    hash, since, sflags, config_settings_hash(cfg));
	} else {
		shell_print(sh, "marker: none (hash now 0x%08x)", config_settings_hash(cfg));
	}
	return 0;
}

static int cmd_geom_set(const struct shell *sh, size_t argc, char **argv)
{
	uint8_t field;

	if (strcmp(argv[1], "volume") == 0) {
		field = UNIT_GEOM_VOLUME;
	} else if (strcmp(argv[1], "area") == 0) {
		field = UNIT_GEOM_AREA;
	} else {
		shell_error(sh, "expected 'volume' or 'area', got '%s'", argv[1]);
		return -EINVAL;
	}
	char *end;
	unsigned long v = strtoul(argv[2], &end, 10);

	if (end == argv[2] || *end != '\0' || v > UINT16_MAX) {
		shell_error(sh, "value '%s' not a number in [0,65535]", argv[2]);
		return -EINVAL;
	}
	int rc = main_set_unit_geometry(field, (uint16_t)v);

	if (rc) {
		shell_error(sh, "%s %lu rejected (%d; the BLE write answers %s)", argv[1], v,
			    rc, rc == -EIO ? "0x0E" : "0x13");
		return rc;
	}
	return cmd_geom_show(sh, 1, NULL);
}

static int cmd_geom_clear(const struct shell *sh, size_t argc, char **argv)
{
	int rc = unit_geometry_clear();

	if (rc) {
		shell_error(sh, "clear failed: %d", rc);
		return rc;
	}
	shell_print(sh, "flux/unit deleted; the marker moves at the next config load "
		    "or write, not now");
	return cmd_geom_show(sh, 1, NULL);
}

/* The 0x002C data file list, as the app reads it. */
static int cmd_sd_files(const struct shell *sh, size_t argc, char **argv)
{
	ARG_UNUSED(argc);
	ARG_UNUSED(argv);
	static struct storage_file_entry list[STORAGE_FILE_LIST_MAX];
	static const char *const kinds[] = { "current", "LOST", "FRGN", "V2BAK", "other",
					     "ARCH" };
	uint8_t count, flags;

	if (storage_get_file_list(list, &count, &flags)) {
		shell_error(sh, "files: card swap pending (0x81)");
		return -ESTALE;
	}
	shell_print(sh, "%u file(s), list_flags 0x%02x", count, flags);
	for (uint8_t i = 0; i < count; i++) {
		const struct storage_file_entry *e = &list[i];

		shell_print(sh, "[%u] %-7s #%u v%u flags 0x%02x writer "
			    "%02X:%02X:%02X:%02X:%02X:%02X created %u count %u%s size %u",
			    i, kinds[MIN(e->kind, 5)], e->number, e->file_version,
			    e->valid_flags, e->writer_addr[5], e->writer_addr[4],
			    e->writer_addr[3], e->writer_addr[2], e->writer_addr[1],
			    e->writer_addr[0], e->created_timestamp, e->cycle_count,
			    (e->valid_flags & STORAGE_FILE_COUNT_KNOWN) ? "" : "?",
			    e->file_size);
	}
	return 0;
}

static volatile bool fcheck_active = true;

static bool fcheck_progress(void)
{
	return true;
}

/* Read a listed file the way the 9-byte request does (scan, then every
 * record through the sparse index) and check each record's CRC. */
static int cmd_sd_fcheck(const struct shell *sh, size_t argc, char **argv)
{
	uint8_t index = (uint8_t)strtoul(argv[1], NULL, 0);
	uint32_t first = (argc > 2) ? strtoul(argv[2], NULL, 0) : 1;
	uint32_t last = (argc > 3) ? strtoul(argv[3], NULL, 0) : UINT32_MAX;
	uint32_t count, ok = 0, bad = 0, ts_first = 0, ts_last = 0;
	int64_t t0 = k_uptime_get();
	int rc;

	if (ble_service_is_connected()) {
		shell_error(sh, "fcheck: refused with a BLE link up");
		return -EBUSY;
	}
	rc = storage_file_prepare(index, &fcheck_active, fcheck_progress, &count);
	if (rc) {
		shell_error(sh, "fcheck: prepare rc=%d", rc);
		return rc;
	}
	shell_print(sh, "fcheck: file %u has %u records (prepare %lld ms)", index,
		    count, k_uptime_get() - t0);
	last = MIN(last, count);
	t0 = k_uptime_get();
	/* One mount for the whole read, as the BLE transfer holds. */
	rc = storage_mount();
	if (rc) {
		shell_error(sh, "fcheck: mount rc=%d", rc);
		return rc;
	}
	for (uint32_t n = first; n >= 1 && n <= last; n++) {
		uint16_t len;

		rc = storage_file_read_cycle(index, n, dump_buf, sizeof(dump_buf), &len);
		if (rc || len < CYCLE_FOOTER_SIZE + 4) {
			shell_error(sh, "fcheck: read %u rc=%d", n, rc);
			bad++;
			continue;
		}
		uint32_t stored = sys_get_le32(&dump_buf[len - CYCLE_FOOTER_SIZE]);

		if (crc32_ieee(dump_buf, len - CYCLE_FOOTER_SIZE) == stored) {
			ok++;
		} else {
			shell_error(sh, "fcheck: record %u CRC mismatch", n);
			bad++;
		}
		if (n == first) {
			ts_first = sys_get_le32(dump_buf);
		}
		ts_last = sys_get_le32(dump_buf);
		power_feed_watchdog();
	}
	storage_unmount();
	shell_print(sh, "fcheck: %u-%u: %u CRC-valid, %u bad, %lld ms; start "
		    "times %u .. %u", first, last, ok, bad, k_uptime_get() - t0,
		    ts_first, ts_last);
	return bad ? -EIO : 0;
}

/* Bench copies for the multi-file check: header rewritten, records copied. */
static int cmd_sd_copy(const struct shell *sh, size_t argc, char **argv)
{
	bool lost = !strcmp(argv[1], "lost");
	char name[16];

	if (!lost && strcmp(argv[1], "frgn")) {
		shell_error(sh, "copy lost|frgn <n>");
		return -EINVAL;
	}
	if (ble_service_is_connected()) {
		shell_error(sh, "copy: refused with a BLE link up");
		return -EBUSY;
	}
	int rc = storage_bench_copy(lost, strtoul(argv[2], NULL, 0),
				    (argc > 3) ? strtoul(argv[3], NULL, 0) : 1, name);

	if (rc < 0) {
		shell_error(sh, "copy rc=%d (see RTT); fluxbot.dat untouched", rc);
		return rc;
	}
	shell_print(sh, "copy: %d records as %s; 'flux sd files' lists it", rc, name);
	return 0;
}

static int cmd_sd_park(const struct shell *sh, size_t argc, char **argv)
{
	if (ble_service_is_connected()) {
		shell_error(sh, "park: refused with a BLE link up");
		return -EBUSY;
	}
	int rc = storage_bench_park(strtoul(argv[1], NULL, 0));

	if (rc < 0) {
		shell_error(sh, "park rc=%d (see RTT)", rc);
		return rc;
	}
	shell_print(sh, "park: fluxbot.dat is PARKED.TMP; fluxbot.dat is now a "
		    "foreign copy of %d records. 'flux sd flush' or the next "
		    "storage op renames it to FRGNnnnn.DAT; then 'flux sd unpark'.", rc);
	return 0;
}

static int cmd_sd_unpark(const struct shell *sh, size_t argc, char **argv)
{
	ARG_UNUSED(argc);
	ARG_UNUSED(argv);
	if (ble_service_is_connected()) {
		shell_error(sh, "unpark: refused with a BLE link up");
		return -EBUSY;
	}
	int rc = storage_bench_unpark();

	if (rc == -ENOTEMPTY) {
		shell_error(sh, "unpark: the new fluxbot.dat holds cycles; nothing done");
	} else if (rc) {
		shell_error(sh, "unpark rc=%d (see RTT)", rc);
	} else {
		shell_print(sh, "unpark: PARKED.TMP is fluxbot.dat again; reset now");
	}
	return rc;
}

SHELL_STATIC_SUBCMD_SET_CREATE(sub_flux_geom,
	SHELL_CMD(show, NULL, "effective chamber geometry, its source, flux/unit, file default, marker",
		  cmd_geom_show),
	SHELL_CMD_ARG(set, NULL, "set volume|area <n> — the 0x001A/0x001B write path (flash, marker)",
		      cmd_geom_set, 3, 0),
	SHELL_CMD(clear, NULL, "delete flux/unit (bench only; no BLE equivalent)", cmd_geom_clear),
	SHELL_SUBCMD_SET_END);

SHELL_STATIC_SUBCMD_SET_CREATE(sub_flux_servo,
	SHELL_CMD_ARG(hold, NULL, "hold on|off — continuous PWM hold", cmd_servo_hold, 2, 0),
	SHELL_CMD_ARG(pos, NULL, "pos <us> — set position (needs '5v on' + 'hold on')",
		      cmd_servo_pos, 2, 0),
	SHELL_CMD(open, NULL, "full lid open (rail + hall verify + retries)", cmd_servo_open),
	SHELL_CMD(close, NULL, "full lid close (rail + hall verify + retries)", cmd_servo_close),
	SHELL_SUBCMD_SET_END);

SHELL_STATIC_SUBCMD_SET_CREATE(sub_flux_sd,
	SHELL_CMD(test, NULL, "mount, report cycle count, unmount", cmd_sd_test),
	SHELL_CMD(flush, NULL, "drain the RAM ring to the data file (STORAGE_OP_FLUSH)",
		  cmd_sd_flush),
	SHELL_CMD(mount, NULL, "refcounted storage_mount(), HELD until 'sd unmount'",
		  cmd_sd_mount),
	SHELL_CMD(unmount, NULL, "refcounted storage_unmount()", cmd_sd_unmount),
	SHELL_CMD(rmdata, NULL, "DELETE fluxbot.dat, recreate fresh file + empty index",
		  cmd_sd_rmdata),
	SHELL_CMD(rm, NULL, "DELETE fluxbot.dat only (keeps marker) — data-loss test, then reset",
		  cmd_sd_rm),
	SHELL_CMD(corrupt-hdr, NULL, "overwrite fluxbot.dat header magic — data-loss test, then reset",
		  cmd_sd_corrupt_hdr),
	SHELL_CMD(retime-hdr, NULL, "add 1 s to fluxbot.dat created_timestamp — card-swap stand-in",
		  cmd_sd_retime_hdr),
	SHELL_CMD(convert-v3, NULL, "one-time v2 -> v3 conversion of this unit's fluxbot.dat (IDLE, no link)",
		  cmd_sd_convert_v3),
	SHELL_CMD(files, NULL, "the data file list (0x002C)", cmd_sd_files),
	SHELL_CMD_ARG(fcheck, NULL, "fcheck <index> [first] [last] — read a listed file as the "
		      "9-byte request does, check every CRC", cmd_sd_fcheck, 2, 2),
	SHELL_CMD_ARG(copy, NULL, "copy lost|frgn <n> [repeat] — first n records (repeat times) "
		      "to LOST/FRGNnnnn.DAT, header rewritten (fluxbot.dat only read)",
		      cmd_sd_copy, 3, 1),
	SHELL_CMD_ARG(park, NULL, "park <n> — fluxbot.dat to PARKED.TMP, a foreign copy of n "
		      "records as fluxbot.dat (FRGN rename test)", cmd_sd_park, 2, 0),
	SHELL_CMD(unpark, NULL, "PARKED.TMP back to fluxbot.dat if the new file is empty; reset after",
		  cmd_sd_unpark),
	SHELL_CMD(mkfs, NULL, "FORMAT the card as FAT (erases it) — for exFAT/NTFS cards that mount -19",
		  cmd_sd_mkfs),
	SHELL_CMD(verifyoff, NULL, "check the SD P-FET actually cuts power", cmd_sd_verifyoff),
	SHELL_CMD_ARG(raw, NULL, "raw <lba> [n<=8] — unmounted sector read into a RAM buffer",
		      cmd_sd_raw, 2, 1),
	SHELL_CMD_ARG(scan, NULL, "scan <lba> <count> — list sectors starting with \"FLUX\"",
		      cmd_sd_scan, 3, 0),
	SHELL_CMD_ARG(power, NULL, "power on|off — drive the SD P-FET directly",
		      cmd_sd_power, 2, 0),
	SHELL_SUBCMD_SET_END);

SHELL_STATIC_SUBCMD_SET_CREATE(sub_flux_alarm,
	SHELL_CMD(show, NULL, "sticky alarm flags, lost cycles, data-file marker", cmd_alarm_show),
	SHELL_CMD(ack, NULL, "clear the sticky alarm (same as the app ack)", cmd_alarm_ack),
	SHELL_SUBCMD_SET_END);

SHELL_STATIC_SUBCMD_SET_CREATE(sub_flux_rtc,
	SHELL_CMD_ARG(set, NULL, "set <unix_ts> — write the RTC (same path as BLE Time Sync)",
		      cmd_rtc_set, 2, 0),
	SHELL_CMD(show, NULL, "current RTC timestamp + validity", cmd_rtc_show),
	SHELL_SUBCMD_SET_END);

SHELL_STATIC_SUBCMD_SET_CREATE(sub_flux_dump,
	SHELL_CMD_ARG(samples, NULL, "samples <idx> — per-sample CSV of one cycle",
		      cmd_dump_samples, 2, 0),
	SHELL_SUBCMD_SET_END);

SHELL_STATIC_SUBCMD_SET_CREATE(sub_flux_inject,
	SHELL_CMD(mount-fail, NULL, "one-shot: next mount fails after card init",
		  cmd_inject_mount_fail),
	SHELL_CMD(config-read-err, NULL,
		  "one-shot via GPREGRET2: next boot's config load fails -EIO",
		  cmd_inject_config_read_err),
	SHELL_CMD(torn-write, NULL,
		  "one-shot: next cycle write torn + truncate fails",
		  cmd_inject_torn_write),
	SHELL_CMD_ARG(boot-mount-fail, NULL,
		      "boot-mount-fail <n> — fail the first n mounts after reset",
		      cmd_inject_boot_mount_fail, 2, 0),
	SHELL_CMD(config-midread-err, NULL,
		  "one-shot via GPREGRET2: next boot's config.txt read fails after line 1",
		  cmd_inject_config_midread_err),
	SHELL_CMD(header-read-err, NULL,
		  "one-shot via GPREGRET2: next boot's data-file header read fails",
		  cmd_inject_header_read_err),
	SHELL_CMD(index-read-err, NULL,
		  "one-shot via GPREGRET2: next boot's index scan read fails at record 4",
		  cmd_inject_index_read_err),
	SHELL_CMD(verify-fail, NULL,
		  "one-shot: next cycle write's read-back fails",
		  cmd_inject_verify_fail),
	SHELL_CMD_ARG(refuse-file, NULL,
		      "refuse-file on|off: refuse this unit's own data file as foreign (sticky)",
		      cmd_inject_refuse_file, 2, 0),
	SHELL_CMD_ARG(newfile-slow, NULL,
		      "newfile-slow before|after: one-shot, stall the next New Data File write",
		      cmd_inject_newfile_slow, 2, 0),
	SHELL_CMD(status, NULL, "show armed/disarmed state of all injections",
		  cmd_inject_status),
	SHELL_SUBCMD_SET_END);

SHELL_STATIC_SUBCMD_SET_CREATE(sub_flux_config,
	SHELL_CMD_ARG(set, NULL, "set <field> <value> — BLE-write-path validate/clamp/persist",
		      cmd_config_set, 3, 0),
	SHELL_SUBCMD_SET_END);

SHELL_STATIC_SUBCMD_SET_CREATE(sub_flux,
	SHELL_CMD(probe, NULL, "presence: RTC / BME280 / CO2 / hall / reed", cmd_probe),
	SHELL_CMD(reed, NULL, "post EVENT_REED_SWITCH (synthetic swipe → BLE mode)", cmd_reed),
	SHELL_CMD_ARG(dump, &sub_flux_dump,
		      "dump per-cycle battery CSV: dump [start] [count] | dump samples <idx>",
		      cmd_dump, 1, 2),
	SHELL_CMD(inject, &sub_flux_inject, "one-shot fault injections", NULL),
	SHELL_CMD(config, &sub_flux_config, "config field set via the BLE write path", NULL),
	SHELL_CMD(geom, &sub_flux_geom, "chamber geometry: show | set | clear", NULL),
	SHELL_CMD(env, NULL, "one CO2+BME280 reading (sensors_read_single)", cmd_env),
	SHELL_CMD(co2, NULL, "one raw CO2 measurement (co2_sensor_measure)", cmd_co2),
	SHELL_CMD(battery, NULL, "cached ring + live battery mV (live valid lid-open only)",
		  cmd_battery),
	SHELL_CMD_ARG(5v, NULL, "5v on|off — servo rail", cmd_rail_5v, 2, 0),
	SHELL_CMD(servo, &sub_flux_servo, "servo exercise", NULL),
	SHELL_CMD(sd, &sub_flux_sd, "SD card exercise", NULL),
	SHELL_CMD(alarm, &sub_flux_alarm, "data-loss alarm", NULL),
	SHELL_CMD(rtc, &sub_flux_rtc, "RTC set/show", NULL),
	SHELL_SUBCMD_SET_END);

SHELL_CMD_REGISTER(flux, &sub_flux, "Fluxbot bench commands (debug builds only)", NULL);
