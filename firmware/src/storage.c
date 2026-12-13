/* SPDX-License-Identifier: MIT */
/*
 * Fluxbot - Storage Module
 * Dedicated thread for SD card operations with RAM failure buffer.
 *
 * Architecture: All SD card I/O runs in a separate low-priority thread
 * to avoid blocking sensor sampling or BLE operations.
 *
 * If the SD card is unavailable or a write fails, serialized cycle
 * data is stored in a RAM ring buffer. On the next successful SD
 * mount, buffered records are drained to disk before writing the
 * new cycle. If the ring buffer is full, the oldest record is
 * overwritten (data loss, but the most recent data survives).
 *
 * The SD card is power-cycled after each write to save energy.
 */

#include <zephyr/kernel.h>
#include <zephyr/logging/log.h>
#include <zephyr/device.h>
#include <zephyr/drivers/gpio.h>
#include <zephyr/pm/device.h>
#include <zephyr/storage/disk_access.h>
#include <zephyr/fs/fs.h>
#include <zephyr/sys/atomic.h>
#include <zephyr/sys/crc.h>
#include <ff.h>
#include <stdio.h>
#include <string.h>
#include <ctype.h>

#ifdef CONFIG_FLUXBOT_BENCH_SHELL
#include <hal/nrf_power.h>
#endif
#include <nrfx.h>         /* NRF_FICR->DEVICEADDR, the unit's address */

#include <zephyr/app_version.h>

#include "storage.h"
#include "alarm.h"
#include "cycle.h"
#include "config.h"
#include "power.h"
#include "rtc.h"

LOG_MODULE_REGISTER(storage, LOG_LEVEL_INF);

/*
 * Configuration
 */
#define STORAGE_STACK_SIZE  2048
#define STORAGE_PRIORITY    12      /* Lower priority than sensors */
#define DATA_FILE_PATH      "/SD:/fluxbot.dat"
#define CONFIG_FILE_PATH    "/SD:/config.txt"
#define MOUNT_POINT         "/SD:"

/* The data file header (struct file_header, FILE_MAGIC,
 * FILE_FORMAT_VERSION) is defined in cycle.h. */

/*
 * Maximum serialized cycle record size — from cycle.h.
 * Used for ring buffer slot sizing and scratch buffers.
 */
#define CYCLE_RECORD_MAX_SIZE   CYCLE_RECORD_SIZE

/*
 * Storage thread
 */
K_THREAD_STACK_DEFINE(storage_stack, STORAGE_STACK_SIZE);
static struct k_thread storage_thread;

/*
 * Message queue for storage operations
 */
enum storage_op {
    STORAGE_OP_WRITE_CYCLE,
    STORAGE_OP_LOAD_CONFIG,
    STORAGE_OP_SAVE_CONFIG,
    STORAGE_OP_FLUSH,
    STORAGE_OP_SHUTDOWN,
    STORAGE_OP_BUILD_INDEX,
    STORAGE_OP_BACKUP_CONFIG,
    STORAGE_OP_VERIFY_PRESENCE,
    STORAGE_OP_APPEND_CAL_LOG,
    STORAGE_OP_ADOPT_CARD,
    STORAGE_OP_NEW_DATA_FILE,
};

/*
 * Cycle writes are serialized at queue time on the CALLER's thread into
 * one of these slots, so the caller can reuse its cycle struct the moment
 * storage_queue_write() returns. (Previously the msg carried a pointer to
 * the caller's struct and serialization happened at dequeue — a timed-out
 * save followed by cycle_init() tore the record mid-serialize, after the
 * CRC, making the corruption undetectable.)
 *
 * Two slots: worst realistic case is one timed-out save still queued when
 * the next save is requested. A third concurrent save fails loudly at the
 * call site instead of silently corrupting.
 */
struct pending_write {
    atomic_t in_use;
    uint16_t len;
    uint8_t  data[CYCLE_RECORD_MAX_SIZE];
};
static struct pending_write pending_writes[2];

struct storage_msg {
    enum storage_op op;
    uint32_t seq;                               /* Identifies this op's result */
    union {
        struct pending_write *pending;          /* For WRITE_CYCLE */
        const struct fluxbot_config *config;    /* For SAVE_CONFIG */
    };
};

/* Max blocking ops that can be in flight at once: the msgq depth and the
 * done-sem limit are the same semantic quantity. */
#define STORAGE_MAX_INFLIGHT 4

K_MSGQ_DEFINE(storage_msgq, sizeof(struct storage_msg), STORAGE_MAX_INFLIGHT, 4);

/*
 * Semaphore for blocking operations.
 *
 * A single sem is shared by every blocking op and acts only as a wake-up.
 * Each op carries a monotonic seq and its result goes into its own slot of
 * op_results, which the waiter reads by seq (see storage_wait_seq), so a
 * caller never takes another op's result, and an op finishing after its
 * caller timed out cannot be mistaken for the next caller's.
 */
K_SEM_DEFINE(storage_done_sem, 0, STORAGE_MAX_INFLIGHT);

/*
 * SD access serialization.
 *
 * ELM FatFS is not reentrant (CONFIG_FS_FATFS_REENTRANT is not set), and
 * the BLE transfer workqueue reads cycles while the storage thread may
 * concurrently write config or cycle data. sd_lock serializes every
 * filesystem session. Zephyr k_mutex is recursive, so ops that call
 * mount_sd()/unmount_sd() while already holding the lock nest safely.
 *
 * mount_users refcounts the mount (protected by sd_lock): SD power is cut
 * only when the last user unmounts, so a storage-thread op landing in the
 * middle of a BLE transfer batch can no longer power off the card under
 * the transfer's open file.
 */
K_MUTEX_DEFINE(sd_lock);
static uint8_t mount_users;

/*
 * Filesystem state
 */
static FATFS fat_fs;
static struct fs_mount_t mount_point = {
    .type = FS_FATFS,
    .fs_data = &fat_fs,
    .mnt_point = MOUNT_POINT,
};

/*
 * SD SPI bus (spi3). Suspended whenever SD power is gated off so SCK/MOSI/MISO go
 * to the spi3_sleep (hi-Z) state and stop back-powering the card through its ESD
 * diodes — otherwise the FET power-cycle never actually resets the card.
 */
static const struct device *const sd_spi = DEVICE_DT_GET(DT_NODELABEL(spi3));

/*
 * CS is a dedicated GPIO (cs-gpios, active-low) — NOT part of the spi3 pinctrl, so
 * PM-suspending spi3 leaves CS driven high. Driven high it back-powers the card
 * through its ESD diode while VDD is gated, so we drive it physical-low while
 * suspended and inactive-high (deasserted) for the card's power-up clock sequence.
 * The SPI core reclaims CS on the next transfer.
 */
static const struct gpio_dt_spec sd_cs =
    GPIO_DT_SPEC_GET_BY_IDX(DT_NODELABEL(spi3), cs_gpios, 0);

static void sd_bus_suspend(void)
{
    int ret = pm_device_action_run(sd_spi, PM_DEVICE_ACTION_SUSPEND);
    if (ret && ret != -EALREADY) {
        LOG_WRN("SD SPI suspend failed: %d", ret);
    }
    /* GPIO_OUTPUT_ACTIVE = logical-active = physical LOW (active-low) → no back-power */
    (void)gpio_pin_configure_dt(&sd_cs, GPIO_OUTPUT_ACTIVE);
}

static void sd_bus_resume(void)
{
    /* GPIO_OUTPUT_INACTIVE = deasserted = physical HIGH, ready for power-up clocks */
    (void)gpio_pin_configure_dt(&sd_cs, GPIO_OUTPUT_INACTIVE);
    int ret = pm_device_action_run(sd_spi, PM_DEVICE_ACTION_RESUME);
    if (ret && ret != -EALREADY) {
        LOG_WRN("SD SPI resume failed: %d", ret);
    }
}
static uint32_t total_cycles = 0;

/*
 * Blocking-op result plumbing.
 *
 * op_results:  a small ring of {seq, result}, one slot per recent op, indexed
 *              by seq. Each op writes only its own slot, so a later op cannot
 *              overwrite an earlier op's result before that op's waiter has
 *              read it (unless STORAGE_RESULT_SLOTS more ops finish first).
 * seq_counter: assigns each op a unique, monotonically increasing seq.
 *              Assigned via atomic_inc because both the main thread and the
 *              Bluetooth RX thread (GATT config writes) enqueue blocking ops
 *              and are not otherwise serialized.
 *
 * Slots start with seq 0 and seqs start at 1 (see storage_next_seq), so no op
 * ever matches an empty slot.
 */
#define STORAGE_RESULT_SLOTS 8
struct storage_op_result {
    uint32_t seq;
    int result;
};
static struct storage_op_result op_results[STORAGE_RESULT_SLOTS];
static struct k_spinlock op_results_lock;
static atomic_t seq_counter = ATOMIC_INIT(0);

static inline uint32_t storage_next_seq(void)
{
    /* atomic_inc returns the pre-increment value; +1 makes the first seq 1. */
    return (uint32_t)atomic_inc(&seq_counter) + 1;
}

/* Publish an op's result in its own slot, then wake a waiter. */
static void storage_complete(uint32_t seq, int result)
{
    k_spinlock_key_t key = k_spin_lock(&op_results_lock);
    op_results[seq % STORAGE_RESULT_SLOTS] =
        (struct storage_op_result){ .seq = seq, .result = result };
    k_spin_unlock(&op_results_lock, key);
    k_sem_give(&storage_done_sem);
}

#define MAX_CYCLE_INDEX 10000
static uint32_t cycle_offsets[MAX_CYCLE_INDEX];
static bool index_built;

/*
 * Offset of a torn tail in the data file, 0 when there is none. Set when a
 * short write could not be rolled back (the partial record stays on disk)
 * and by build_cycle_index() when it finds such a tail at EOF. The next
 * write positions here instead of EOF, so the ring drain (which still holds
 * the torn record) overwrites the garbage and the file is whole again. The
 * file header is 16 bytes, so a real tear is never at 0.
 */
static uint32_t torn_offset;

/*
 * Integrity tracking.
 *
 * had_valid_data_file: latches true once ensure_data_file() opens an existing
 * file with valid magic. Used to distinguish a true first-boot fresh start
 * (recreate is fine) from a mid-run file disappearance (recreate is wrong —
 * we'd be hiding data loss). It covers one boot only; across resets the
 * data-file marker in the settings store (alarm.c) covers the same case.
 *
 * storage_compromised: current-state indicator. Set when:
 *   - the data file was previously valid but is now missing/corrupt, or
 *   - post-write read-back verification fails, or
 *   - the IDLE-time presence check fails.
 * Latches once set: cleared only by reboot or when verify_presence()
 * re-confirms the file header (verify_after_write() does NOT clear it, and
 * neither function inspects the file tail). While true it does not gate the
 * write path; its only effect is that main.c ORs it into the next cycle's
 * status_flags as STATUS_SD_ERROR, surfacing the fault to the app. (The
 * refusal to recreate a vanished file is driven separately by
 * had_valid_data_file, above, not by this flag.)
 */
static bool had_valid_data_file = false;
static bool storage_compromised = false;

/* Every compromise also raises the sticky alarm, which outlives this boot
 * and clears only on an app ack (alarm.c). */
static void mark_compromised(void)
{
    storage_compromised = true;
    alarm_raise(ALARM_SD_FAULT);
}

#ifdef CONFIG_FLUXBOT_BENCH_SHELL
/* Bench fault injection flags — armed by 'flux inject ...' (bench_shell.c),
 * one-shot, cleared at the point they fire. Declared in storage.h. */
bool storage_inject_mount_fail;
bool storage_inject_torn_write;
bool storage_inject_verify_fail;
bool storage_inject_refuse_file;
uint8_t storage_inject_new_file_slow;
#endif

/*
 * RAM ring buffer for SD failure recovery
 *
 * Each slot holds one serialized cycle record (up to CYCLE_RECORD_MAX_SIZE).
 * We track the actual length per slot since records are variable-length.
 *
 * Memory usage: STORAGE_RAM_BUFFER_COUNT × (CYCLE_RECORD_MAX_SIZE + 2)
 * (5 slots ≈ 32 KB at the current 6517-byte max record)
 */
struct ring_entry {
    uint16_t len;                               /* Actual serialized length */
    uint8_t  data[CYCLE_RECORD_MAX_SIZE];       /* Serialized cycle record */
};

static struct {
    struct ring_entry entries[STORAGE_RAM_BUFFER_COUNT];
    uint16_t head;      /* Next write position */
    uint16_t count;     /* Number of occupied slots */
} ring;

/* Buffer for cycle read operations (BLE transfer) */
static uint8_t read_buffer[CYCLE_RECORD_MAX_SIZE];

/* Config read by STORAGE_OP_LOAD_CONFIG; copied into app.config by
 * storage_load_config() on the caller's thread only when its wait succeeds. */
static struct fluxbot_config load_buf;

/* One line for STORAGE_OP_APPEND_CAL_LOG; the caller waits, so one slot. */
#define CAL_LOG_PATH   MOUNT_POINT "/CALLOG.CSV"
#define CAL_LOG_HEADER "time_utc_s,kind,result,co2_before_ppm,co2_after_ppm," \
                       "pressure_hpa,temperature_c,flags,firmware\n"
static char cal_log_line[96];
K_MUTEX_DEFINE(cal_log_lock);

/* The last record written this boot, re-read at the start of the next cycle
 * write (delayed re-verify). The SD rail is switched off between writes, so
 * that read comes from the card's flash, not from a cache which may still
 * hold the bytes just written. last_rec_len == 0 = nothing to re-verify. */
static uint32_t last_rec_offset;
static uint16_t last_rec_len;
static uint32_t last_rec_cycle;

/*
 * External callbacks from main.c
 * main_on_save_complete sets internal state, so it stays as a callback.
 * Config access uses main_get_config() / main_on_config_changed().
 */
extern void main_on_save_complete(int result);
extern int main_on_config_changed(void);
extern struct fluxbot_config *main_get_config(void);
extern void main_on_last_collected_reset(void);
extern void main_on_new_data_file(void);

/*
 * Card identity, for spotting a card swapped while the unit is powered.
 * The header's created_timestamp is written once, when the file is made,
 * so it identifies the file: a header which still reads FLUX but carries a
 * different created_timestamp from the one adopted this boot is another
 * card (or a file recreated on a PC). The identity is adopted at the first
 * valid open (normally the boot index build) and again only by
 * STORAGE_OP_ADOPT_CARD. card_swapped is set by any check which sees a
 * different file; while it is set, cycle writes go to the RAM ring, ring
 * drains are skipped (the index and write offset belong to the old card),
 * config saves return -ESTALE and downloads are refused, until main reloads
 * at the next IDLE or BLE-mode entry with no link up.
 */
static bool identity_known;
static uint32_t known_created_ts;
static atomic_t card_swapped = ATOMIC_INIT(0);

/* Compare a valid header with the adopted identity. Adopts it when none is
 * known yet and adopt is true. Returns true (and latches card_swapped) when
 * the file differs. */
static bool card_identity_changed(const struct file_header *h, bool adopt)
{
    if (!identity_known) {
        if (adopt) {
            identity_known = true;
            known_created_ts = h->created_timestamp;
        }
        return false;
    }
    if (h->created_timestamp == known_created_ts) {
        return false;
    }
    if (!atomic_set(&card_swapped, 1)) {
        LOG_WRN("Data file changed (created %u -> %u): card swapped, "
                "reloading index and config at the next IDLE or BLE-mode entry",
                known_created_ts, h->created_timestamp);
    }
    return true;
}

/* The unit's own BLE static address (the one the controller advertises),
 * least significant byte first: FICR DEVICEADDR with the two top bits set.
 * Read from FICR so a data file created at boot, before bt_enable(), still
 * gets it. */
void storage_unit_addr(uint8_t addr[6])
{
    uint32_t lo = NRF_FICR->DEVICEADDR[0];
    uint32_t hi = NRF_FICR->DEVICEADDR[1];

    addr[0] = (uint8_t)lo;
    addr[1] = (uint8_t)(lo >> 8);
    addr[2] = (uint8_t)(lo >> 16);
    addr[3] = (uint8_t)(lo >> 24);
    addr[4] = (uint8_t)hi;
    addr[5] = (uint8_t)(hi >> 8) | 0xC0;
}

/*
 * What a data file header allows. Only a v3 file written by this unit is
 * adopted and appended to. A v3 file written by another unit is renamed
 * aside as FRGNnnnn.DAT (refused like a v2 file if the rename fails). A FLUX
 * file of another format version needs the one-time conversion; it is left
 * untouched, with cycles held in the RAM ring, and re-checked at every
 * storage op (so a file converted in place is adopted at the next IDLE
 * retry). Anything else is a bad header, renamed aside as LOSTnnnn.DAT.
 */
enum hdr_class { HDR_OK, HDR_BAD, HDR_NOT_V3, HDR_FOREIGN };

static enum hdr_class classify_header(const struct file_header *h, int nread)
{
    uint8_t own[6];

    if (nread < 8 || h->magic != FILE_MAGIC) {
        return HDR_BAD;
    }
    if (h->format_version != FILE_FORMAT_VERSION) {
        return HDR_NOT_V3;
    }
    if (nread < (int)sizeof(*h)) {
        return HDR_BAD;
    }
    storage_unit_addr(own);
    return memcmp(h->writer_addr, own, sizeof(own)) ? HDR_FOREIGN : HDR_OK;
}

/*
 * 0x002A cache: the identity of the data file the storage thread last
 * adopted, created or refused. Written by the storage thread, read by the
 * BT RX thread, so copies go under a spinlock; never read from the card on
 * a GATT read.
 */
static struct storage_identity ident_cache;
static struct k_spinlock ident_lock;

static void ident_set(const struct file_header *h, enum hdr_class cls)
{
    struct storage_identity id = { 0 };

    if (h) {
        id.file_version = (uint8_t)MIN(h->format_version, 0xFF);
        if (id.file_version == 0) {
            id.file_version = 0xFF;   /* 0 means "no file" on the wire */
        }
    }
    if (h && (cls == HDR_OK || cls == HDR_FOREIGN)) {
        id.valid_flags = STORAGE_IDENT_FILE_VALID;
        if (h->header_flags & FILE_HEADER_FLAG_RTC_SET) {
            id.valid_flags |= STORAGE_IDENT_CREATED_RTC;
        }
        memcpy(id.writer_addr, h->writer_addr, sizeof(id.writer_addr));
        id.created_timestamp = h->created_timestamp;
        id.device_id_hash = h->device_id_hash;
    }
    k_spinlock_key_t key = k_spin_lock(&ident_lock);
    ident_cache = id;
    k_spin_unlock(&ident_lock, key);
}

/* A refused file: log, raise the alarm (persisted only on a change) and
 * report it on 0x002A. Never a fault: no compromise, no SD_FAULT. */
static void refuse_data_file(const struct file_header *h, enum hdr_class cls)
{
    if (cls == HDR_NOT_V3) {
        LOG_WRN("Data file is format v%u, not v%u: refused until converted "
                "(bench tool 'flux sd convert-v3'); cycles held in RAM",
                h->format_version, FILE_FORMAT_VERSION);
    } else {
        LOG_WRN("Data file was written by unit %02X:%02X:%02X:%02X:%02X:%02X: "
                "refused; cycles held in RAM",
                h->writer_addr[5], h->writer_addr[4], h->writer_addr[3],
                h->writer_addr[2], h->writer_addr[1], h->writer_addr[0]);
    }
    alarm_raise(ALARM_FILE_NOT_V3);
    ident_set(h, cls);
}

/* Read the data file header from a mounted card into h (zero-filled past
 * what was read). Returns the bytes read or a negative errno. */
static int read_header_bytes(struct fs_file_t *file, struct file_header *h)
{
    memset(h, 0, sizeof(*h));
    return fs_read(file, h, sizeof(*h));
}

/* Read the data file header from a mounted card. 0 when it carries the FLUX
 * magic and at least the v2 fields (enough for created_timestamp, which the
 * swap check compares), or a negative errno (-ENOENT no file, -EINVAL bad
 * header). */
static int read_data_file_header(struct file_header *h)
{
    struct fs_file_t file;

    fs_file_t_init(&file);
    int ret = fs_open(&file, DATA_FILE_PATH, FS_O_READ);
    if (ret) {
        return ret;
    }
    ret = read_header_bytes(&file, h);
    fs_close(&file);
    if (ret < 0) {
        return ret;
    }
    return (ret >= FILE_HEADER_SIZE_V2 && h->magic == FILE_MAGIC) ? 0 : -EINVAL;
}

/*
 * Ring buffer helpers
 */
static void ring_push(const uint8_t *data, uint16_t len)
{
    if (len > CYCLE_RECORD_MAX_SIZE) {
        LOG_ERR("Cycle too large for ring buffer (%d > %d)", len, CYCLE_RECORD_MAX_SIZE);
        return;
    }

    struct ring_entry *entry = &ring.entries[ring.head];
    memcpy(entry->data, data, len);
    entry->len = len;

    ring.head = (ring.head + 1) % STORAGE_RAM_BUFFER_COUNT;
    if (ring.count < STORAGE_RAM_BUFFER_COUNT) {
        ring.count++;
    } else {
        /* Buffer full — oldest record overwritten */
        LOG_WRN("RAM buffer full, oldest cycle lost");
        alarm_cycles_lost(1);
    }

    LOG_INF("Cycle buffered in RAM (%d/%d slots used)", ring.count, STORAGE_RAM_BUFFER_COUNT);
}

/*
 * Get pointer to oldest buffered entry (for draining).
 * Returns NULL if ring is empty.
 */
static struct ring_entry *ring_peek_oldest(void)
{
    if (ring.count == 0) {
        return NULL;
    }

    /* Oldest is at (head - count) wrapped */
    uint16_t oldest = (ring.head + STORAGE_RAM_BUFFER_COUNT - ring.count)
                      % STORAGE_RAM_BUFFER_COUNT;
    return &ring.entries[oldest];
}

/*
 * Remove oldest entry after successful write.
 */
static void ring_pop(void)
{
    if (ring.count > 0) {
        ring.count--;
    }
}

/*
 * Tear down the disk layer and cut SD power after a failed or finished
 * mount. fs_mount() failure after a successful card init leaves the disk
 * refcount held (no deinit-on-failure in fat_fs.c), which makes every
 * retry skip real card re-init on a freshly power-cycled card.
 */
static void sd_abort_mount(void)
{
    /* Force a full disk de-init so the next mount re-runs CMD0/ACMD41 instead of
     * trusting the SDMMC driver's cached "initialized" flag across the power cut.
     * The bool* arg bypasses the refcount and forces the stop. */
    bool force = true;
    disk_access_ioctl("SD", DISK_IOCTL_CTRL_DEINIT, &force);

    /* Drop the SPI bus to hi-Z before removing VDD so its pins don't back-power
     * the card while it's gated off. */
    sd_bus_suspend();
    power_sd_enable(false);
}

/*
 * Mount SD card with power control. Refcounted: only the first user
 * powers up and mounts; later users just increment the count.
 */
static int mount_sd(void)
{
    int ret;

    k_mutex_lock(&sd_lock, K_FOREVER);

    if (mount_users > 0) {
        mount_users++;
        k_mutex_unlock(&sd_lock);
        return 0;
    }

    /* Enable SD card power and let the rail ramp with the SPI bus held quiet
     * (suspended) and CS deasserted (high), so the card gets a clean power-on;
     * then bring the bus up. */
    power_sd_enable(true);
    (void)gpio_pin_configure_dt(&sd_cs, GPIO_OUTPUT_INACTIVE);
    k_sleep(K_MSEC(500));
    sd_bus_resume();

#ifdef CONFIG_FLUXBOT_BENCH_SHELL
    {
        uint32_t reg = nrf_power_gpregret_get(NRF_POWER, 1);
        if ((reg & CONFIG_INJECT_BOOT_MOUNT_FAIL_MASK) == CONFIG_INJECT_BOOT_MOUNT_FAIL_TAG) {
            uint32_t n = reg & ~CONFIG_INJECT_BOOT_MOUNT_FAIL_MASK;
            nrf_power_gpregret_set(NRF_POWER, 1,
                                   (n > 1) ? (CONFIG_INJECT_BOOT_MOUNT_FAIL_TAG | (n - 1)) : 0);
            LOG_ERR("BENCH-INJECT boot-mount-fail fired (%u left): simulating "
                    "fs_mount failure", (unsigned)(n - 1));
            /* No disk init happened, so undo only the bus and power steps.
             * A forced DEINIT here, before the first sd_init() of the boot,
             * dereferences the card's NULL sdhc pointer and bus-faults. */
            sd_bus_suspend();
            power_sd_enable(false);
            k_mutex_unlock(&sd_lock);
            return -EIO;
        }
    }

    if (storage_inject_mount_fail) {
        storage_inject_mount_fail = false;
        /* Mount-failure injection: run the real card init that fs_mount would do
         * first, then report the fs_mount step itself as failed. This
         * reproduces the exact pre-fix leak state (disk refcount held, no
         * filesystem) so the sd_abort_mount() below is what makes the NEXT
         * mount succeed on the power-cycled card. */
        (void)disk_access_ioctl("SD", DISK_IOCTL_CTRL_INIT, NULL);
        LOG_ERR("BENCH-INJECT mount-fail fired: card init done, "
                "simulating fs_mount failure");
        sd_abort_mount();
        k_mutex_unlock(&sd_lock);
        return -EIO;
    }
#endif

    int64_t t0 = k_uptime_get();
    ret = fs_mount(&mount_point);
    if (ret) {
        LOG_ERR("Mount failed: %d", ret);
        sd_abort_mount();
        k_mutex_unlock(&sd_lock);
        return ret;
    }

    mount_users = 1;
    LOG_INF("SD card mounted (%lld ms)", k_uptime_get() - t0);
    k_mutex_unlock(&sd_lock);
    return 0;
}

/*
 * Unmount SD card. Power is cut only when the last user releases.
 */
static int unmount_sd(void)
{
    int ret = 0;

    k_mutex_lock(&sd_lock, K_FOREVER);

    if (mount_users == 0) {
        k_mutex_unlock(&sd_lock);
        return 0;
    }
    if (--mount_users > 0) {
        k_mutex_unlock(&sd_lock);
        return 0;
    }

    ret = fs_unmount(&mount_point);
    if (ret) {
        LOG_ERR("Unmount failed: %d", ret);
    }

    sd_abort_mount();
    LOG_INF("SD card unmounted, power off");
    k_mutex_unlock(&sd_lock);
    return ret;
}

/* Public mount/unmount for bulk-read callers (e.g. BLE transfer) */
int storage_mount(void)  { return mount_sd(); }
int storage_unmount(void) { return unmount_sd(); }

/* Set when the files on the card change (a data file created or renamed
 * aside); the storage thread rebuilds the 0x002C list after the op. */
static bool file_list_dirty;

/*
 * Move fluxbot.dat aside as the first free <prefix>nnnn.DAT (prefix is four
 * letters: LOST for a bad header, FRGN for another unit's file, ARCH for a
 * file archived on request), keeping its bytes. fs_rename replaces an
 * existing destination, so pick a free name.
 * path gets the new name. Returns 0 or a negative errno.
 */
#define ASIDE_PATH_LEN sizeof(MOUNT_POINT "/LOST0000.DAT")

static int move_data_file_aside(const char *prefix, char *path)
{
    struct fs_dirent dirent;

    for (int n = 0; n < 10000; n++) {
        snprintf(path, ASIDE_PATH_LEN, MOUNT_POINT "/%.4s%04d.DAT", prefix, n);
        if (fs_stat(path, &dirent) == -ENOENT) {
            int ret = fs_rename(DATA_FILE_PATH, path);

            if (ret == 0) {
                file_list_dirty = true;
            }
            return ret;
        }
    }
    return -ENOSPC;
}

/* Move a data file with a bad header out of the way as LOSTnnnn.DAT, keeping
 * its bytes for raw recovery. Returns 0 or a negative errno. */
static int set_aside_data_file(void)
{
    char path[ASIDE_PATH_LEN];
    int ret = move_data_file_aside("LOST", path);

    if (ret == 0) {
        LOG_ERR("Data file had a bad header: kept as %s", path);
    }
    return ret;
}

/*
 * Ensure data file exists with valid header.
 *
 * A data file this device has seen before is never truncated or silently
 * replaced. Within one boot, had_valid_data_file refuses any
 * recreate. Across resets, the settings-store marker (alarm.c) records that
 * a file existed: if it is then missing, a new file is created and
 * ALARM_DATA_FILE_LOST raised. A file with a bad header is always renamed
 * aside first, never truncated.
 */
static int ensure_data_file(void)
{
    struct fs_file_t file;
    struct file_header header;
    uint32_t marker_ts, marker_hash;
    bool bad_header = false;
    int ret;

    fs_file_t_init(&file);

    /* Try to open existing file */
    ret = fs_open(&file, DATA_FILE_PATH, FS_O_RDWR);
    if (ret == 0) {
        /* Read and validate header */
        ret = read_header_bytes(&file, &header);
        fs_close(&file);
#ifdef CONFIG_FLUXBOT_BENCH_SHELL
        if (nrf_power_gpregret_get(NRF_POWER, 1) ==
            STORAGE_INJECT_HDR_READ_ERR_MAGIC) {
            nrf_power_gpregret_set(NRF_POWER, 1, 0);
            LOG_ERR("BENCH-INJECT header-read-err fired: simulating a data "
                    "file header read error (-EIO)");
            ret = -EIO;
        }
#endif
        if (ret < 0) {
            /* An I/O error says nothing about the header: setting the file
             * aside here would strand good data and restart the cycle
             * numbering. Leave it alone; the IDLE retry opens it again. */
            LOG_ERR("Data file header read failed: %d — not setting it "
                    "aside", ret);
            mark_compromised();
            return ret;
        }
        enum hdr_class cls = classify_header(&header, ret);

        /* A different file from the one adopted this boot, whatever its
         * version: refuse the operation in hand until main reloads for the
         * new card (the reload re-classifies it). Checked first, so a
         * swapped-in v2 or foreign card still triggers the reload. */
        if (ret >= FILE_HEADER_SIZE_V2 && header.magic == FILE_MAGIC &&
            card_identity_changed(&header, cls == HDR_OK)) {
            return -ESTALE;
        }
#ifdef CONFIG_FLUXBOT_BENCH_SHELL
        if (cls == HDR_OK && storage_inject_refuse_file) {
            /* Stands in for a foreign file whose rename failed: refused,
             * never renamed (it is this unit's real file). */
            LOG_WRN("BENCH-INJECT refuse-file: treating this unit's own v3 "
                    "file as a foreign file which could not be renamed");
            refuse_data_file(&header, HDR_FOREIGN);
            return -ENOTSUP;
        }
#endif
        if (cls == HDR_FOREIGN) {
            /* Another unit's file: keep it whole as FRGNnnnn.DAT and start
             * a file of our own. Nothing is lost, so no alarm; the app
             * finds it in the 0x002C list. If the rename fails, refuse it
             * as before, so nothing is ever appended to it. */
            char path[ASIDE_PATH_LEN];

            ret = move_data_file_aside("FRGN", path);
            if (ret == 0) {
                LOG_WRN("Data file was written by unit "
                        "%02X:%02X:%02X:%02X:%02X:%02X: kept as %s, "
                        "starting a new file",
                        header.writer_addr[5], header.writer_addr[4],
                        header.writer_addr[3], header.writer_addr[2],
                        header.writer_addr[1], header.writer_addr[0], path);
                goto create_new;
            }
            LOG_ERR("Foreign data file rename failed (%d)", ret);
            refuse_data_file(&header, cls);
            return -ENOTSUP;
        }
        if (cls == HDR_NOT_V3) {
            refuse_data_file(&header, cls);
            return -ENOTSUP;
        }
        if (cls == HDR_OK) {
            /* Valid file — cycle count is now set by build_cycle_index().
             * A different identity from the marker is a legitimate card
             * swap: adopt it. */
            LOG_INF("Data file opened");
            had_valid_data_file = true;
            alarm_marker_set(header.created_timestamp, header.device_id_hash);
            ident_set(&header, cls);
            return 0;
        }
        bad_header = true;
    } else if (ret != -ENOENT) {
        /* Not a clean "no such file": the card or filesystem errored. A
         * create here could open and truncate a file that does exist. */
        LOG_ERR("Data file open failed: %d — not recreating", ret);
        mark_compromised();
        return ret;
    }

    /* If we ever saw a valid file this boot, refuse to silently recreate.
     * The file vanishing or going corrupt mid-run is a hard error — creating
     * a new file would hide the data loss, as an earlier field failure did.
     */
    if (had_valid_data_file) {
        LOG_ERR("Data file disappeared after previously being valid — "
                "refusing to recreate. Storage marked compromised.");
        mark_compromised();
        return -EIO;
    }

    if (bad_header) {
        ret = set_aside_data_file();
        if (ret) {
            LOG_ERR("Bad data file header and rename failed (%d) — "
                    "refusing to overwrite", ret);
            mark_compromised();
            return -EIO;
        }
        alarm_raise(ALARM_DATA_FILE_LOST);
    } else if (alarm_marker_get(&marker_ts, &marker_hash)) {
        LOG_ERR("Data file created %u is missing — starting a new file, "
                "alarm raised", marker_ts);
        alarm_raise(ALARM_DATA_FILE_LOST);
    }

create_new:
    /* Create new file (also after a foreign file was renamed aside, which
     * is neither a vanished file nor a lost one) */
    LOG_INF("Creating new data file");
    file_list_dirty = true;
    ret = fs_open(&file, DATA_FILE_PATH, FS_O_CREATE | FS_O_RDWR);
    if (ret) {
        LOG_ERR("Create failed: %d", ret);
        return ret;
    }

    /* Write header */
    header.magic = FILE_MAGIC;
    header.format_version = FILE_FORMAT_VERSION;
    header.firmware_version = (APP_VERSION_MAJOR << 8) | APP_VERSION_MINOR;

    /* Hash device ID (djb2) for file identification */
    extern struct fluxbot_config *main_get_config(void);
    struct fluxbot_config *cfg = main_get_config();
    uint32_t hash = 5381;
    for (const char *p = cfg->device_id; *p; p++) {
        hash = ((hash << 5) + hash) + (uint8_t)*p;
    }
    header.device_id_hash = hash;
    header.created_timestamp = (uint32_t)rtc_get_timestamp();
    header.header_flags = rtc_time_valid() ? FILE_HEADER_FLAG_RTC_SET : 0;
    /* (writer, created_timestamp) identifies a file in the app, so never
     * repeat or go below an earlier file's: with the RTC unset or behind,
     * stamp one above the highest so far, not marked as RTC time.
     * alarm_df_max() never exceeds DF_CREATED_TS_MAX, so the + 1 cannot
     * wrap to 0. */
    uint32_t df_max = alarm_df_max();
    if (header.created_timestamp <= df_max ||
        header.created_timestamp > DF_CREATED_TS_MAX) {
        uint32_t next = df_max + 1;

        if (df_max >= DF_CREATED_TS_MAX) {
            next = DF_CREATED_TS_MAX;
            LOG_ERR("No created time left above %u: the new file repeats it",
                    df_max);
        }
        LOG_WRN("RTC time %u is not after the last data file's %u: "
                "stamping the new file %u (not RTC time)",
                header.created_timestamp, df_max, next);
        header.created_timestamp = next;
        header.header_flags = 0;
    }
    storage_unit_addr(header.writer_addr);

    ret = fs_write(&file, &header, sizeof(header));
    fs_close(&file);

    if (ret != sizeof(header)) {
        LOG_ERR("Header write failed");
        return -EIO;
    }

    alarm_marker_set(header.created_timestamp, header.device_id_hash);
    identity_known = true;
    known_created_ts = header.created_timestamp;
    ident_set(&header, HDR_OK);
    total_cycles = 0;
    torn_offset = 0;
    last_rec_len = 0;   /* the last record written was in the old file */
    return 0;
}

/*
 * SD write retry configuration
 */
#define SD_WRITE_MAX_RETRIES    3

/*
 * Write raw serialized bytes to the data file.
 * Retries up to SD_WRITE_MAX_RETRIES times on failure.
 * Returns 0 on success, negative errno on failure.
 */
static int write_raw_to_file(const uint8_t *data, uint16_t len)
{
    struct fs_file_t file;
    int ret;

    for (int attempt = 1; attempt <= SD_WRITE_MAX_RETRIES; attempt++) {
        fs_file_t_init(&file);

        /* Zephyr's FatFS backend seeks to EOF before every write on a file
         * opened with FS_O_APPEND, so an overwrite of a torn tail must open
         * without it and position explicitly. */
        ret = fs_open(&file, DATA_FILE_PATH,
                      torn_offset != 0 ? FS_O_RDWR : (FS_O_RDWR | FS_O_APPEND));
        if (ret) {
            LOG_WRN("SD open attempt %d/%d failed: %d",
                    attempt, SD_WRITE_MAX_RETRIES, ret);
            if (attempt < SD_WRITE_MAX_RETRIES) {
                k_sleep(K_MSEC(100));
            }
            continue;
        }

        /* Seek to end to get actual write position — fs_tell() after
         * FS_O_APPEND open may return 0 on some FAT implementations.
         * A torn tail left by an earlier failed write is overwritten
         * instead: everything from torn_offset on is garbage, and its
         * record is still in the RAM ring queued ahead of this one. */
        uint32_t write_offset;
        if (torn_offset != 0) {
            ret = fs_seek(&file, torn_offset, FS_SEEK_SET);
            if (ret) {
                LOG_WRN("SD seek to torn tail %u failed: %d",
                        torn_offset, ret);
                fs_close(&file);
                ret = -EIO;
                if (attempt < SD_WRITE_MAX_RETRIES) {
                    k_sleep(K_MSEC(100));
                }
                continue;
            }
            write_offset = torn_offset;
            LOG_WRN("Overwriting torn tail at offset %u", write_offset);
        } else {
            fs_seek(&file, 0, FS_SEEK_END);
            write_offset = fs_tell(&file);
        }

#ifdef CONFIG_FLUXBOT_BENCH_SHELL
        if (storage_inject_torn_write) {
            storage_inject_torn_write = false;
            /* Torn-write injection: write half the record for real, then take
             * the truncate-failed branch below — a genuine garbage tail
             * stays on disk at write_offset. Verifies the compromised
             * latch now and build_cycle_index()'s stop at next boot.
             * fs_close flushes the partial bytes to the card. */
            (void)fs_write(&file, data, len / 2U);
            LOG_ERR("BENCH-INJECT torn-write fired: %u of %u bytes left at "
                    "offset %u, simulating truncate failure",
                    len / 2U, len, write_offset);
            mark_compromised();
            torn_offset = write_offset;
            fs_close(&file);
            return -EIO;
        }
#endif

        ret = fs_write(&file, data, len);
        if (ret != len) {
            LOG_WRN("SD write attempt %d/%d failed: expected %d, wrote %d",
                    attempt, SD_WRITE_MAX_RETRIES, len, ret);
            /* A short write leaves partial bytes at EOF; retrying would
             * append the full record after that garbage and permanently
             * corrupt the stream for the index scanner. Truncate back to
             * the pre-write offset first. If even the truncate fails,
             * stop retrying — appending after garbage is worse than
             * falling back to the RAM ring buffer. */
            if (fs_truncate(&file, write_offset) != 0) {
                LOG_ERR("Truncate after short write failed — aborting retries");
                /* The rollback failed: the file now carries a partial-record
                 * garbage tail at write_offset. Latch the compromised flag so
                 * the next cycle's status surfaces STATUS_SD_ERROR to the app,
                 * and remember the tear so the next write (the ring drain,
                 * which still holds this record) overwrites it rather than
                 * appending after it. If no write ever succeeds again,
                 * build_cycle_index() finds the same tail at EOF on the next
                 * boot and sets torn_offset itself. */
                mark_compromised();
                torn_offset = write_offset;
                fs_close(&file);
                return -EIO;
            }
            fs_close(&file);
            if (attempt < SD_WRITE_MAX_RETRIES) {
                k_sleep(K_MSEC(100));
            }
            ret = -EIO;
            continue;
        }

        /* The bytes are written; finish the file. An overwrite of a torn
         * tail can be shorter than the torn bytes, so cut the file at the
         * end of this record, or a new buried tail is left behind. A failed
         * truncate, sync or close leaves the record's state on the card
         * unknown: handle it as a torn write at write_offset, so the record
         * goes back to the RAM ring and the next write overwrites it. */
        int tret = (torn_offset != 0) ? fs_truncate(&file, write_offset + len)
                                      : 0;
        int sret = fs_sync(&file);
        int cret = fs_close(&file);
        if (tret || sret || cret) {
            LOG_ERR("SD write finish failed at offset %u (truncate %d, sync "
                    "%d, close %d) — storage marked compromised",
                    write_offset, tret, sret, cret);
            mark_compromised();
            torn_offset = write_offset;
            return -EIO;
        }

        if (torn_offset != 0) {
            LOG_INF("Torn tail at %u healed", torn_offset);
            torn_offset = 0;
        }
        total_cycles++;
        last_rec_offset = write_offset;
        last_rec_len = len;
        last_rec_cycle = total_cycles;
        if (index_built && total_cycles <= MAX_CYCLE_INDEX) {
            cycle_offsets[total_cycles - 1] = write_offset;
            LOG_INF("Index update: cycle %d -> offset %u (index_built=%d)",
                    total_cycles, write_offset, index_built);
        } else {
            LOG_WRN("Index NOT updated: cycle %d, index_built=%d, max=%d",
                    total_cycles, index_built, MAX_CYCLE_INDEX);
        }
        if (attempt > 1) {
            LOG_INF("Cycle %d written to SD (%d bytes, attempt %d)",
                    total_cycles, len, attempt);
        } else {
            LOG_INF("Cycle %d written to SD (%d bytes)", total_cycles, len);
        }
        return 0;
    }

    LOG_ERR("SD write failed after %d attempts", SD_WRITE_MAX_RETRIES);
    return ret;
}

/*
 * Read back the cycle just written and confirm the on-disk bytes match
 * what we serialized: header magic intact, full record reads back, trailing
 * CRC32 matches the recomputed CRC over the rest of the record.
 *
 * Catches a failure mode seen in the field where fs_write() returned
 * success but the filesystem metadata was actually corrupt — the next open
 * found the file missing entirely. With verification we'd have flagged
 * storage_compromised at that point instead of silently losing 933 cycles.
 *
 * Caller (handle_write_cycle) holds the SD mount and has just written `len`
 * bytes at cycle_offsets[total_cycles - 1]. Uses read_buffer, which is
 * safe because the storage thread holds sd_lock for the whole op and
 * storage_read_cycle() now reads into the caller's own buffer.
 *
 * Sets storage_compromised on any failure. Does NOT clear it on success —
 * a single good write does not undo a garbage tail left by an earlier failed
 * truncate, so the flag latches until reboot or the IDLE presence check
 * (verify_presence) re-confirms the file header (it does not inspect the
 * tail). Does NOT return an error — the write itself succeeded; this is a
 * secondary signal surfaced via the flag.
 */
static int verify_record_at(uint32_t offset, uint16_t len, uint32_t cycle,
                            const char *stage)
{
    struct fs_file_t file;
    fs_file_t_init(&file);

    int ret = fs_open(&file, DATA_FILE_PATH, FS_O_READ);
    if (ret) {
        LOG_ERR("%s: open failed (%d) for cycle %u — storage marked "
                "compromised", stage, ret, cycle);
        mark_compromised();
        return ret;
    }
    ret = fs_seek(&file, offset, FS_SEEK_SET);
    if (ret) {
        LOG_ERR("%s: seek to cycle %u offset %u failed (%d) — "
                "storage marked compromised", stage, cycle, offset, ret);
        mark_compromised();
        fs_close(&file);
        return ret;
    }
    ret = fs_read(&file, read_buffer, len);
    fs_close(&file);
    if (ret != len) {
        LOG_ERR("%s: short read at cycle %u (got %d, expected %u) — "
                "storage marked compromised", stage, cycle, ret, len);
        mark_compromised();
        return -EIO;
    }

    /* CRC trailer (little-endian, last 4 bytes of the record) */
    uint32_t stored_crc = ((uint32_t)read_buffer[len - 4])
                        | ((uint32_t)read_buffer[len - 3] << 8)
                        | ((uint32_t)read_buffer[len - 2] << 16)
                        | ((uint32_t)read_buffer[len - 1] << 24);
    uint32_t actual_crc = crc32_ieee(read_buffer, len - 4);
    if (actual_crc != stored_crc) {
        LOG_ERR("%s: CRC mismatch at cycle %u (stored=0x%08x, "
                "computed=0x%08x) — storage marked compromised",
                stage, cycle, stored_crc, actual_crc);
        mark_compromised();
        return -EIO;
    }
    return 0;
}

/*
 * Delayed re-verify: re-read the previous cycle's record at the start of the
 * next cycle write. The read-back in verify_after_write() runs while the card
 * is still powered and may be served from its cache, so it did not catch a
 * card which later lost records it had acknowledged (Aug 2026, six weeks of
 * filler). By the next write the SD rail has been off, so this read comes
 * from the card's flash. A failure cannot recover the record (its RAM copy
 * is gone) but latches SD_FAULT, so the loss is raised at once.
 */
static void reverify_previous_record(void)
{
    if (last_rec_len < 4) {
        return;
    }
    if (verify_record_at(last_rec_offset, last_rec_len, last_rec_cycle,
                         "Re-verify") == 0) {
        LOG_INF("Re-verify: cycle %u reads back after the card power cycle",
                last_rec_cycle);
    }
    last_rec_len = 0;
}

static int verify_after_write(uint16_t len)
{
    /* total_cycles can exceed the index capacity (write_raw_to_file keeps
     * counting past MAX_CYCLE_INDEX); cycle_offsets[total_cycles-1] would
     * read out of bounds. */
    if (!index_built || total_cycles == 0 || total_cycles > MAX_CYCLE_INDEX ||
        len < 4) {
        return 0;
    }
#ifdef CONFIG_FLUXBOT_BENCH_SHELL
    if (storage_inject_verify_fail) {
        storage_inject_verify_fail = false;
        LOG_ERR("BENCH-INJECT verify-fail fired: treating cycle %u's "
                "read-back as a CRC mismatch", total_cycles);
        mark_compromised();
        return -EIO;
    }
#endif

    struct fs_file_t file;
    fs_file_t_init(&file);

    int ret = fs_open(&file, DATA_FILE_PATH, FS_O_READ);
    if (ret) {
        LOG_ERR("Verify: open failed (%d) immediately after write — "
                "storage marked compromised", ret);
        mark_compromised();
        return ret;
    }

    /* Header magic check */
    struct file_header header;
    ret = fs_read(&file, &header, sizeof(header));
    if (ret != sizeof(header) || header.magic != FILE_MAGIC) {
        LOG_ERR("Verify: header bad after write at cycle %u "
                "(read=%d, magic=0x%08x) — storage marked compromised",
                total_cycles, ret,
                (ret == sizeof(header)) ? header.magic : 0);
        mark_compromised();
        fs_close(&file);
        return -EIO;
    }

    fs_close(&file);

    /* Read the cycle we just wrote back and check its CRC */
    ret = verify_record_at(cycle_offsets[total_cycles - 1], len,
                           total_cycles, "Verify");
    if (ret != 0) {
        return ret;
    }

    /* Full verify path passed for THIS record. The compromised flag is not
     * cleared here: a prior failure within this boot may have left a garbage
     * tail on disk that one good write does not repair. The flag latches until
     * reboot or until verify_presence() re-confirms the file header (it does
     * not inspect the tail). */
    if (storage_compromised) {
        LOG_INF("Post-write verify passed at cycle %u, but storage stays "
                "compromised until reboot/presence check", total_cycles);
    }
    return 0;
}

/*
 * IDLE-time presence + header check. Mounts the SD, opens the data file,
 * confirms the header magic, then unmounts. Called once per IDLE entry so
 * we catch a file disappearance well before the next cycle save would.
 *
 * Sets storage_compromised on failure; clears it on the all-clean tail
 * (natural recovery). Runs on the storage thread via
 * STORAGE_OP_VERIFY_PRESENCE.
 */
static void verify_presence(void)
{
    int ret = mount_sd();
    if (ret) {
        LOG_ERR("IDLE verify: SD mount failed (%d) — "
                "storage marked compromised", ret);
        mark_compromised();
        return;
    }

    struct fs_file_t file;
    fs_file_t_init(&file);

    ret = fs_open(&file, DATA_FILE_PATH, FS_O_READ);
    if (ret) {
        LOG_ERR("IDLE verify: data file missing (%d) — "
                "storage marked compromised", ret);
        mark_compromised();
        unmount_sd();
        return;
    }

    struct file_header header;
    ret = read_header_bytes(&file, &header);
    fs_close(&file);
    unmount_sd();

    enum hdr_class cls = classify_header(&header, ret);

    if (cls == HDR_BAD) {
        LOG_ERR("IDLE verify: magic mismatch (read=%d, magic=0x%08x) — "
                "storage marked compromised", ret,
                (ret >= 4) ? header.magic : 0);
        mark_compromised();
        return;
    }

    /* A valid file, but possibly another card's: not a fault, so no
     * compromise; card_swapped asks main to reload. Only an own v3 file
     * is adopted here. */
    if (ret >= FILE_HEADER_SIZE_V2) {
        (void)card_identity_changed(&header, cls == HDR_OK);
    }
    if (cls != HDR_OK) {
        /* A refused (v2 or foreign) file: not a fault either; the IDLE
         * index retry re-checks it and reports it on 0x002A. */
        return;
    }

    /* Full verify path passed. If the flag had been set by an earlier
     * failure (within this boot), clear it now — natural recovery. */
    if (storage_compromised) {
        LOG_INF("Storage recovered after IDLE presence check");
        storage_compromised = false;
    }
}

/*
 * Drain buffered records to SD card.
 * Called after a successful mount, before writing the new cycle.
 * Stops on first write failure.
 * Returns number of records successfully drained.
 */
static int drain_ring_buffer(void)
{
    int drained = 0;

    while (ring.count > 0) {
        struct ring_entry *entry = ring_peek_oldest();
        if (!entry) {
            break;
        }

        int ret = write_raw_to_file(entry->data, entry->len);
        if (ret) {
            LOG_ERR("Drain failed after %d records: %d", drained, ret);
            return drained;
        }

        ring_pop();
        drained++;

        /* Feed watchdog — draining many records takes time */
        power_feed_watchdog();
    }

    if (drained > 0) {
        LOG_INF("Drained %d buffered cycles to SD", drained);
    }
    return drained;
}

/*
 * Handle a cycle write request.
 * The record was already serialized at queue time; attempt SD write with
 * buffer drain, fall back to RAM buffer on failure. Releases the slot.
 *
 * Returns: 0 = written to SD, 1 = buffered in RAM
 */
static int handle_write_cycle(struct pending_write *pw)
{
    int ret;

    /* Try to mount SD */
    ret = mount_sd();
    if (ret) {
        LOG_WRN("SD unavailable, buffering in RAM");
        ring_push(pw->data, pw->len);
        ret = 1;  /* Buffered, not an error */
        goto done;
    }

    /* Ensure data file exists */
    ret = ensure_data_file();
    if (ret) {
        LOG_ERR("Data file setup failed: %d", ret);
        ring_push(pw->data, pw->len);
        unmount_sd();
        ret = 1;
        goto done;
    }

    /* Re-read the record the previous write left, now the card has been
     * powered off and on (the delayed re-verify). */
    reverify_previous_record();

    /* Drain any previously buffered (older) records first, so the on-disk
     * order stays chronological — the app's last_collected watermark relies
     * on it. If the drain can't flush everything, don't write the new cycle
     * ahead of the older buffered ones; push it onto the ring too. */
    drain_ring_buffer();
    if (ring.count > 0) {
        LOG_WRN("Drain incomplete, buffering new cycle in RAM to keep order");
        ring_push(pw->data, pw->len);
        unmount_sd();
        ret = 1;
        goto done;
    }

    /* Write the new cycle */
    ret = write_raw_to_file(pw->data, pw->len);
    if (ret) {
        LOG_ERR("SD write failed, buffering in RAM");
        ring_push(pw->data, pw->len);
        unmount_sd();
        ret = 1;
        goto done;
    }

    /* Read back the cycle we just wrote and check header + CRC. On a
     * mismatch the record is not trusted on the card: undo the count, keep
     * the record in the RAM ring, and let the next write overwrite it at the
     * same offset (storage is already marked compromised). */
    if (verify_after_write(pw->len) != 0) {
        LOG_ERR("Cycle %u failed its read-back; kept in RAM, the next write "
                "overwrites it at offset %u", total_cycles, last_rec_offset);
        torn_offset = last_rec_offset;
        total_cycles--;
        last_rec_len = 0;
        ring_push(pw->data, pw->len);
        unmount_sd();
        ret = 1;
        goto done;
    }

    /* Success — unmount and power off SD to save energy */
    unmount_sd();
    ret = 0;

done:
    atomic_set(&pw->in_use, 0);
    return ret;
}

/*
 * Arm the torn-tail overwrite at `offset`, but only when the last indexed
 * record before it still passes its CRC. On a card with an older tear
 * buried under later appends, the scan can stop inside data which is
 * recoverable byte by byte; overwriting there would destroy it. If the
 * previous record does not check out, leave the tail alone and mark storage
 * compromised instead. Leaves the file position undefined (the caller stops
 * scanning).
 */
static void arm_torn_overwrite(struct fs_file_t *file, uint32_t offset)
{
    if (total_cycles > 0) {
        uint32_t prev = cycle_offsets[total_cycles - 1];
        uint32_t len = offset - prev;
        bool ok = false;

        if (len >= 4 && len <= sizeof(read_buffer) &&
            fs_seek(file, prev, FS_SEEK_SET) == 0 &&
            fs_read(file, read_buffer, len) == (int)len) {
            uint32_t stored = ((uint32_t)read_buffer[len - 4])
                            | ((uint32_t)read_buffer[len - 3] << 8)
                            | ((uint32_t)read_buffer[len - 2] << 16)
                            | ((uint32_t)read_buffer[len - 1] << 24);
            ok = (crc32_ieee(read_buffer, len - 4) == stored);
        }
        if (!ok) {
            LOG_ERR("cycle index: record before the tail at %u fails its "
                    "CRC; not overwriting (possible older buried tear), "
                    "storage marked compromised", (unsigned)offset);
            mark_compromised();
            return;
        }
    }
    LOG_WRN("cycle index: next write overwrites the tail at %u",
            (unsigned)offset);
    torn_offset = offset;
}

/*
 * Build cycle index for O(1) random access.
 * Scans the data file and records the file offset of each cycle record.
 * Sets total_cycles to the exact on-disk count.
 */
static int build_cycle_index(void)
{
    if (index_built) {
        return 0;
    }

    int ret = mount_sd();
    if (ret) {
        return ret;
    }

    ret = ensure_data_file();
    if (ret) {
        unmount_sd();
        return ret;
    }

    struct fs_file_t file;
    fs_file_t_init(&file);
    ret = fs_open(&file, DATA_FILE_PATH, FS_O_READ);
    if (ret) {
        unmount_sd();
        return ret;
    }

    /* File size, used to reject records that claim to run past EOF (e.g. a
     * garbage tail left by a failed truncate that a later append buried). */
    uint32_t file_size = 0;
    struct fs_dirent dirent;
    if (fs_stat(DATA_FILE_PATH, &dirent) == 0) {
        file_size = dirent.size;
    }

    /* Smallest record this loop can legitimately produce: the smallest header
     * it parses (v2 = 10) with zero baseline/burst samples plus the CRC
     * footer. Anything shorter is a torn/garbage record, not a real cycle. */
    const uint32_t CYCLE_RECORD_MIN_LEN =
        CYCLE_HEADER_SIZE_V2 + CYCLE_FOOTER_SIZE;

    total_cycles = 0;
    torn_offset = 0;
    int scan_err = 0;
#ifdef CONFIG_FLUXBOT_BENCH_SHELL
    bool inject_scan_err = false;
    if (nrf_power_gpregret_get(NRF_POWER, 1) ==
        STORAGE_INJECT_INDEX_READ_ERR_MAGIC) {
        nrf_power_gpregret_set(NRF_POWER, 1, 0);
        inject_scan_err = true;
    }
#endif

    /* Skip file header */
    ret = fs_seek(&file, sizeof(struct file_header), FS_SEEK_SET);
    if (ret) {
        scan_err = ret;
    }

    while (scan_err == 0 && total_cycles < MAX_CYCLE_INDEX) {
        uint32_t offset = fs_tell(&file);
        uint8_t hdr[CYCLE_HEADER_SIZE_V3];
        int bytes = fs_read(&file, hdr, CYCLE_HEADER_SIZE_V2);
#ifdef CONFIG_FLUXBOT_BENCH_SHELL
        if (inject_scan_err && total_cycles == 3) {
            LOG_ERR("BENCH-INJECT index-read-err fired: simulating a read "
                    "error at record 4 (-EIO)");
            bytes = -EIO;
        }
#endif
        if (bytes < 0) {
            /* A read error is not the end of the file: an index built from
             * here would be short, new cycles would reuse numbers the app
             * already holds, and last_collected would be clamped down. */
            scan_err = bytes;
            break;
        }
        if (bytes < CYCLE_HEADER_SIZE_V2) {
            if (bytes > 0) {
                /* A tail shorter than a cycle header: a torn write that
                 * was never rolled back. The next write overwrites it. */
                LOG_ERR("cycle index: %d-byte torn tail at %u (%u cycles "
                        "indexed)", bytes, (unsigned)offset,
                        (unsigned)total_cycles);
                arm_torn_overwrite(&file, offset);
            }
            break;  /* EOF or short read */
        }

        uint16_t baseline_count = hdr[4] | (hdr[5] << 8);
        uint16_t burst_count    = hdr[6] | (hdr[7] << 8);
        uint32_t header_size;
        if (hdr[9] & CYCLE_EXT_FLAG_V4) {
            header_size = CYCLE_HEADER_SIZE_V4;
        } else if (hdr[9] & CYCLE_EXT_FLAG_V3) {
            header_size = CYCLE_HEADER_SIZE_V3;
        } else {
            header_size = CYCLE_HEADER_SIZE_V2;
        }

        uint32_t record_size = header_size
                             + (baseline_count * sizeof(struct sample_record))
                             + (burst_count    * sizeof(struct sample_record))
                             + CYCLE_FOOTER_SIZE;  /* CRC32 footer */

        /* Reject an impossible record length before counting it. Without
         * per-record magic we can't resync, so we stop the index at the first
         * bad record rather than mis-parse everything after it. A plausible
         * header whose record runs past EOF is a torn tail (a short write
         * that was never rolled back): remember it so the next write
         * overwrites it. An out-of-range length is mid-file garbage; stop
         * and leave the bytes alone for raw recovery. */
        if (record_size < CYCLE_RECORD_MIN_LEN ||
            record_size > CYCLE_RECORD_SIZE) {
            LOG_ERR("cycle index: record at %u has impossible length %u; "
                    "stopping index here (%u cycles indexed)",
                    (unsigned)offset, (unsigned)record_size,
                    (unsigned)total_cycles);
            break;
        }
        if (file_size != 0 && offset + record_size > file_size) {
            LOG_ERR("cycle index: torn tail at %u (%u of %u bytes; %u "
                    "cycles indexed)",
                    (unsigned)offset, (unsigned)(file_size - offset),
                    (unsigned)record_size, (unsigned)total_cycles);
            arm_torn_overwrite(&file, offset);
            break;
        }

        cycle_offsets[total_cycles] = offset;
        total_cycles++;

        /* Seek past the rest of this record (we already read the v2-prefix bytes) */
        uint32_t remaining = record_size - CYCLE_HEADER_SIZE_V2;
        ret = fs_seek(&file, remaining, FS_SEEK_CUR);
        if (ret) {
            scan_err = ret;
            break;
        }
    }

    fs_close(&file);
    unmount_sd();

    if (scan_err) {
        LOG_ERR("cycle index: scan failed (%d) after %u cycles; index not "
                "built, the IDLE retry scans again", scan_err,
                (unsigned)total_cycles);
        total_cycles = 0;
        torn_offset = 0;
        return scan_err;
    }

    index_built = true;
    LOG_INF("Cycle index built: %d cycles", total_cycles);
    return 0;
}

/*
 * Data file list (0x002C) and reads from files other than the current one.
 *
 * The list is rebuilt by the storage thread (file_list_dirty, set by a file
 * creation or rename, the boot index and a card adoption) and copied out
 * under flist_lock, so a GATT read never touches the card. The BLE transfer
 * reads another file through a sparse index: the start of every
 * sparse.stride-th record, for one file at a time, filled by a scan on the
 * first request for that file.
 */
static struct storage_file_entry flist[STORAGE_FILE_LIST_MAX];
static char flist_path[STORAGE_FILE_LIST_MAX][sizeof(MOUNT_POINT "/V2BAK000.DAT")];
static uint8_t flist_count;
static uint8_t flist_flags;
static struct k_spinlock flist_lock;

/* Rebuild scratch, storage thread only (its stack is too small for it). */
static struct storage_file_entry flist_new[STORAGE_FILE_LIST_MAX];
static char flist_new_path[STORAGE_FILE_LIST_MAX][sizeof(flist_path[0])];

#define SPARSE_STRIDE   64      /* records per sparse entry, at the start */
#define SPARSE_MAX      256     /* entries; the stride doubles when full */
static struct {
    bool     valid;
    uint8_t  index;
    uint8_t  writer[6];
    uint32_t created;
    uint32_t count;
    uint32_t stride;
    uint16_t n;
    uint32_t next_n;        /* a sequential read of record next_n starts */
    uint32_t next_off;      /* at next_off, without a walk */
    uint32_t off[SPARSE_MAX];
} sparse;

/* Size of the cycle record whose first CYCLE_HEADER_SIZE_V2 bytes are hdr,
 * as build_cycle_index() works it out. */
static uint32_t record_size_of(const uint8_t *hdr)
{
    uint16_t baseline_count = hdr[4] | (hdr[5] << 8);
    uint16_t burst_count    = hdr[6] | (hdr[7] << 8);
    uint32_t header_size;

    if (hdr[9] & CYCLE_EXT_FLAG_V4) {
        header_size = CYCLE_HEADER_SIZE_V4;
    } else if (hdr[9] & CYCLE_EXT_FLAG_V3) {
        header_size = CYCLE_HEADER_SIZE_V3;
    } else {
        header_size = CYCLE_HEADER_SIZE_V2;
    }
    return header_size
         + ((uint32_t)baseline_count + burst_count) * sizeof(struct sample_record)
         + CYCLE_FOOTER_SIZE;
}

static bool record_size_ok(uint32_t size)
{
    return size >= CYCLE_HEADER_SIZE_V2 + CYCLE_FOOTER_SIZE &&
           size <= CYCLE_RECORD_SIZE;
}

/* Case-insensitive compare of n characters (8.3 names come back upper case). */
static bool name_eq(const char *a, const char *b, size_t n)
{
    for (size_t i = 0; i < n; i++) {
        if (toupper((unsigned char)a[i]) != toupper((unsigned char)b[i])) {
            return false;
        }
    }
    return true;
}

/* digits characters of s as a number, or -1 if any is not a digit. */
static int name_number(const char *s, int digits)
{
    int v = 0;

    for (int i = 0; i < digits; i++) {
        if (!isdigit((unsigned char)s[i])) {
            return -1;
        }
        v = v * 10 + (s[i] - '0');
    }
    return v;
}

/* Kind (and number) of a *.DAT name other than fluxbot.dat. */
static uint8_t file_kind(const char *name, uint16_t *number)
{
    size_t len = strlen(name);
    int v;

    *number = 0;
    if (len != 12 || !name_eq(name + 8, ".DAT", 4)) {
        return STORAGE_FILE_KIND_OTHER;
    }
    if ((v = name_number(name + 4, 4)) >= 0) {
        if (name_eq(name, "LOST", 4)) {
            *number = (uint16_t)v;
            return STORAGE_FILE_KIND_LOST;
        }
        if (name_eq(name, "FRGN", 4)) {
            *number = (uint16_t)v;
            return STORAGE_FILE_KIND_FOREIGN;
        }
        if (name_eq(name, "ARCH", 4)) {
            *number = (uint16_t)v;
            return STORAGE_FILE_KIND_ARCHIVE;
        }
    }
    if (name_eq(name, "V2BAK", 5) && (v = name_number(name + 5, 3)) >= 0) {
        *number = (uint16_t)v;
        return STORAGE_FILE_KIND_V2BAK;
    }
    return STORAGE_FILE_KIND_OTHER;
}

/* Fill e from a file's name-derived kind and its header. Downloadable means
 * a v3 header, which also gives the identity (contract: bit 3 implies 0). */
static void describe_file(const char *path, uint32_t size, uint8_t kind,
                          uint16_t number, struct storage_file_entry *e)
{
    struct fs_file_t file;
    struct file_header h;
    int n;

    memset(e, 0, sizeof(*e));
    e->kind = kind;
    e->number = number;
    e->file_size = size;
    fs_file_t_init(&file);
    if (fs_open(&file, path, FS_O_READ)) {
        return;
    }
    n = read_header_bytes(&file, &h);
    fs_close(&file);
    if (n < 8 || h.magic != FILE_MAGIC) {
        return;
    }
    e->file_version = (uint8_t)MIN(h.format_version, 0xFF);
    if (h.format_version == FILE_FORMAT_VERSION && n >= (int)sizeof(h)) {
        e->valid_flags = STORAGE_FILE_IDENTITY | STORAGE_FILE_DOWNLOADABLE;
        if (h.header_flags & FILE_HEADER_FLAG_RTC_SET) {
            e->valid_flags |= STORAGE_FILE_CREATED_RTC;
        }
        memcpy(e->writer_addr, h.writer_addr, sizeof(e->writer_addr));
        e->created_timestamp = h.created_timestamp;
    }
}

/* Rebuild the list from the card. Storage thread (or a bench caller) with
 * sd_lock held. A card which does not mount gives an empty list. */
static void rebuild_file_list(void)
{
    uint8_t count = 0, flags = 0;
    struct fs_dirent ent;
    struct fs_dir_t dir;

    file_list_dirty = false;
    if (mount_sd() == 0) {
        if (fs_stat(DATA_FILE_PATH, &ent) == 0) {
            strcpy(flist_new_path[0], DATA_FILE_PATH);
            describe_file(DATA_FILE_PATH, ent.size, STORAGE_FILE_KIND_CURRENT,
                          0, &flist_new[0]);
            count = 1;
        }
        fs_dir_t_init(&dir);
        if (fs_opendir(&dir, MOUNT_POINT) == 0) {
            while (fs_readdir(&dir, &ent) == 0 && ent.name[0] != '\0') {
                size_t len = strlen(ent.name);
                uint16_t number;

                if (ent.type != FS_DIR_ENTRY_FILE || len < 5 || len > 12 ||
                    !name_eq(ent.name + len - 4, ".DAT", 4) ||
                    name_eq(ent.name, "FLUXBOT.DAT", 12)) {
                    continue;
                }
                if (count == STORAGE_FILE_LIST_MAX) {
                    flags |= STORAGE_FILE_LIST_TRUNCATED;
                    break;
                }
                uint8_t kind = file_kind(ent.name, &number);

                snprintf(flist_new_path[count], sizeof(flist_new_path[0]),
                         MOUNT_POINT "/%s", ent.name);
                describe_file(flist_new_path[count], ent.size, kind, number,
                              &flist_new[count]);
                count++;
            }
            fs_closedir(&dir);
        }
        unmount_sd();
    }

    sparse.valid = false;   /* indices may have moved */
    k_spinlock_key_t key = k_spin_lock(&flist_lock);
    memcpy(flist, flist_new, sizeof(flist[0]) * count);
    memcpy(flist_path, flist_new_path, sizeof(flist_path[0]) * count);
    flist_count = count;
    flist_flags = flags;
    k_spin_unlock(&flist_lock, key);
    LOG_INF("Data file list: %u file(s)%s", count,
            (flags & STORAGE_FILE_LIST_TRUNCATED) ? ", more not listed" : "");
}

/* The unit's own adopted fluxbot.dat, read through the main index. */
static bool entry_is_current_own(const struct storage_file_entry *e)
{
    uint8_t own[6];

    if (e->kind != STORAGE_FILE_KIND_CURRENT ||
        !(e->valid_flags & STORAGE_FILE_IDENTITY) || !identity_known ||
        e->created_timestamp != known_created_ts) {
        return false;
    }
    storage_unit_addr(own);
    return memcmp(e->writer_addr, own, sizeof(own)) == 0;
}

/* The current file's count and size move with every write: report them
 * live while the main index serves it. */
static void entry_live_count(struct storage_file_entry *e)
{
    if (index_built && entry_is_current_own(e)) {
        e->cycle_count = total_cycles;
        e->valid_flags |= STORAGE_FILE_COUNT_KNOWN;
        if (last_rec_len != 0 && last_rec_cycle == total_cycles) {
            e->file_size = MAX(e->file_size, last_rec_offset + last_rec_len);
        }
    }
}

int storage_get_file_list(struct storage_file_entry *out, uint8_t *count,
                          uint8_t *list_flags)
{
    if (atomic_get(&card_swapped)) {
        return -ESTALE;
    }
    k_spinlock_key_t key = k_spin_lock(&flist_lock);
    memcpy(out, flist, sizeof(flist[0]) * flist_count);
    *count = flist_count;
    *list_flags = flist_flags;
    k_spin_unlock(&flist_lock, key);
    if (*count > 0) {
        entry_live_count(&out[0]);
    }
    return 0;
}

bool storage_file_list_full(void)
{
    return flist_count >= STORAGE_FILE_LIST_MAX;
}

/* One entry and its path under flist_lock. */
static int file_entry_get(uint8_t index, struct storage_file_entry *e,
                          char *path)
{
    int ret = -ENOENT;

    if (atomic_get(&card_swapped)) {
        return -ESTALE;
    }
    k_spinlock_key_t key = k_spin_lock(&flist_lock);
    if (index < flist_count) {
        *e = flist[index];
        if (path) {
            strcpy(path, flist_path[index]);
        }
        ret = 0;
    }
    k_spin_unlock(&flist_lock, key);
    if (ret == 0) {
        entry_live_count(e);
    }
    return ret;
}

int storage_get_file_entry(uint8_t index, struct storage_file_entry *out)
{
    return file_entry_get(index, out, NULL);
}

/*
 * New Data File (0x002E): archive fluxbot.dat as ARCHnnnn.DAT and start a
 * new one.
 *
 * The request moves QUEUED -> COMMITTED on the storage thread, once the
 * checks and the ring drain have passed and before anything else changes, or
 * QUEUED -> CANCELLED on the caller's thread when it gives up waiting. Only
 * one of the two can win, so a caller told "cancelled" knows that no new
 * file will appear later. The storage thread sets it back to IDLE when the
 * op ends, whichever way; until then another request gets -EBUSY.
 */
enum new_file_state {
    NEW_FILE_IDLE,
    NEW_FILE_QUEUED,
    NEW_FILE_COMMITTED,
    NEW_FILE_CANCELLED,
};
static atomic_t new_file_state = ATOMIC_INIT(NEW_FILE_IDLE);

/* The caller's config, copied before the op is queued: the op saves it with
 * last_collected 0. Owned by the storage thread while the state is not
 * IDLE. */
static struct fluxbot_config new_file_cfg;

/* Runs with the card mounted. -EMLINK when the file list is full, -ESTALE on
 * a swapped card, -ECANCELED when the caller gave up before the commit. */
static int new_data_file_mounted(void)
{
    char path[ASIDE_PATH_LEN];
    int ret;

    if (!index_built) {
        LOG_WRN("New data file: refused, the cycle index is not built");
        return -EIO;
    }
    ret = ensure_data_file();
    if (ret) {
        return ret;
    }

    /* Cycles still in RAM belong to the old file. */
    reverify_previous_record();
    drain_ring_buffer();
    if (ring.count > 0) {
        LOG_WRN("New data file: refused, %d cycle(s) in RAM would not drain",
                ring.count);
        return -EIO;
    }

    /* An archive past the end of the 0x002C list could not be downloaded. */
    if (total_cycles > 0 && storage_file_list_full()) {
        LOG_WRN("New data file: refused, %d data files are already listed",
                STORAGE_FILE_LIST_MAX);
        return -EMLINK;
    }

#ifdef CONFIG_FLUXBOT_BENCH_SHELL
    uint8_t slow = storage_inject_new_file_slow;

    storage_inject_new_file_slow = 0;
    if (slow == STORAGE_INJECT_SLOW_BEFORE_COMMIT) {
        LOG_ERR("BENCH-INJECT newfile-slow fired: 12 s before the commit");
        k_sleep(K_SECONDS(12));
    }
#endif

    if (!atomic_cas(&new_file_state, NEW_FILE_QUEUED, NEW_FILE_COMMITTED)) {
        LOG_WRN("New data file: cancelled by the caller, nothing changed");
        return -ECANCELED;
    }

#ifdef CONFIG_FLUXBOT_BENCH_SHELL
    if (slow == STORAGE_INJECT_SLOW_AFTER_COMMIT) {
        LOG_ERR("BENCH-INJECT newfile-slow fired: 16 s after the commit");
        k_sleep(K_SECONDS(16));
    }
#endif

    /* The download pointer first: if the power fails before the rename, the
     * app offers old cycles again. The other way round, a pointer left from
     * the old file would hide the new file's first cycles. */
    if (new_file_cfg.last_collected != 0) {
        new_file_cfg.last_collected = 0;
        ret = config_save(&new_file_cfg);
        if (ret) {
            LOG_ERR("New data file: last_collected save failed: %d", ret);
            return ret;
        }
        main_on_last_collected_reset();
    }

    if (total_cycles == 0) {
        LOG_INF("New data file: the current file is already empty");
        main_on_new_data_file();
        return 0;
    }

    /* A requested change, not a lost file: forget the old file before the
     * rename, so a power cut between the two raises no alarm. flux/dfmax
     * stays, so the new created time is above the old one. */
    uint32_t archived = total_cycles;

    alarm_marker_clear();
    ret = move_data_file_aside("ARCH", path);
    if (ret) {
        LOG_ERR("New data file: archive rename failed: %d", ret);
        (void)ensure_data_file();   /* still the current file: mark it again */
        return ret;
    }
    LOG_INF("Data file archived as %s (%u cycles)", path, archived);
    main_on_new_data_file();

    /* Forget the old file. If the create below fails, the index stays
     * unbuilt and the IDLE retry creates the file. */
    had_valid_data_file = false;
    identity_known = false;
    index_built = false;
    total_cycles = 0;
    torn_offset = 0;
    last_rec_len = 0;
    ident_set(NULL, HDR_BAD);
    ret = build_cycle_index();
    if (ret) {
        LOG_ERR("New data file: create failed: %d", ret);
    }
    return ret;
}

static int handle_new_data_file(void)
{
    int ret = -ECANCELED;

    if (atomic_get(&new_file_state) == NEW_FILE_QUEUED) {
        ret = mount_sd();
        if (ret == 0) {
            ret = new_data_file_mounted();
            /* List the files before the answer goes out: the app reads
             * 0x002C straight after it. */
            if (file_list_dirty) {
                rebuild_file_list();
            }
            unmount_sd();
        }
    }
    atomic_set(&new_file_state, NEW_FILE_IDLE);

    /* Only the codes the caller acts on leave here: a card errno such as
     * -ETIMEDOUT or -EROFS must not read as one of the caller's own. */
    if (ret != 0 && ret != -ESTALE && ret != -EMLINK) {
        LOG_WRN("New data file: not done (%d)", ret);
        ret = -EIO;
    }
    return ret;
}

/* Open path and check its header still carries e's identity. */
static int open_listed_file(struct fs_file_t *file, const char *path,
                            const struct storage_file_entry *e)
{
    struct file_header h;

    fs_file_t_init(file);
    int ret = fs_open(file, path, FS_O_READ);

    if (ret) {
        return ret;
    }
    ret = read_header_bytes(file, &h);
    if (ret < (int)sizeof(h) || h.magic != FILE_MAGIC ||
        h.format_version != FILE_FORMAT_VERSION ||
        h.created_timestamp != e->created_timestamp ||
        memcmp(h.writer_addr, e->writer_addr, sizeof(h.writer_addr))) {
        fs_close(file);
        LOG_WRN("%s no longer matches the file list", path);
        return (ret < 0) ? ret : -ENOENT;
    }
    return 0;
}

static void sparse_add(uint32_t record, uint32_t offset)
{
    if (record % sparse.stride != 0) {
        return;
    }
    if (sparse.n == SPARSE_MAX) {
        for (uint16_t i = 0; i < SPARSE_MAX / 2; i++) {
            sparse.off[i] = sparse.off[2 * i];
        }
        sparse.n = SPARSE_MAX / 2;
        sparse.stride *= 2;
        if (record % sparse.stride != 0) {
            return;
        }
    }
    sparse.off[sparse.n++] = offset;
}

/* Scan a listed file into the sparse index, one batch of SPARSE_STRIDE
 * records per SD session, so storage ops and the abort run between
 * batches. Stops the count where build_cycle_index() would (EOF, a torn
 * tail or an impossible record length); a read error fails the scan. */
static int scan_listed_file(uint8_t index, const struct storage_file_entry *e,
                            const char *path, const volatile bool *active,
                            bool (*progress)(void), uint32_t *count)
{
    uint32_t offset = sizeof(struct file_header);
    uint32_t records = 0;
    int64_t t0 = k_uptime_get();
    bool done = false;
    int err = 0;

    k_mutex_lock(&sd_lock, K_FOREVER);
    sparse.valid = false;
    sparse.n = 0;
    sparse.stride = SPARSE_STRIDE;
    k_mutex_unlock(&sd_lock);

    while (!done && err == 0) {
        struct fs_file_t file;
        struct fs_dirent ent;
        uint32_t size = 0;

        k_mutex_lock(&sd_lock, K_FOREVER);
        err = mount_sd();
        if (err == 0) {
            err = fs_stat(path, &ent);
            size = ent.size;
            if (err == 0) {
                err = open_listed_file(&file, path, e);
            }
            if (err == 0) {
                err = fs_seek(&file, offset, FS_SEEK_SET);
                for (int i = 0; err == 0 && i < SPARSE_STRIDE; i++) {
                    uint8_t hdr[CYCLE_HEADER_SIZE_V2];

                    if (!*active) {
                        err = -ECANCELED;
                        break;
                    }
                    int got = fs_read(&file, hdr, sizeof(hdr));

                    if (got < 0) {
                        err = got;
                        break;
                    }
                    uint32_t rs = (got == sizeof(hdr)) ? record_size_of(hdr) : 0;

                    if (!record_size_ok(rs) || offset + rs > size) {
                        done = true;    /* EOF, torn tail or garbage */
                        break;
                    }
                    sparse_add(records, offset);
                    records++;
                    offset += rs;
                    err = fs_seek(&file, offset, FS_SEEK_SET);
                }
                fs_close(&file);
            }
            unmount_sd();
        }
        k_mutex_unlock(&sd_lock);
        if (err == 0 && !done && !progress()) {
            err = -ECANCELED;
        }
    }

    if (err) {
        LOG_WRN("Scan of %s stopped (%d) after %u records", path, err,
                (unsigned)records);
        return err;
    }
    LOG_INF("Scanned %s: %u records in %lld ms (sparse stride %u)", path,
            (unsigned)records, k_uptime_get() - t0, (unsigned)sparse.stride);

    k_mutex_lock(&sd_lock, K_FOREVER);
    sparse.index = index;
    memcpy(sparse.writer, e->writer_addr, sizeof(sparse.writer));
    sparse.created = e->created_timestamp;
    sparse.count = records;
    sparse.next_n = 0;
    sparse.valid = true;
    k_mutex_unlock(&sd_lock);

    /* The entry carries its count until the list is rebuilt. */
    k_spinlock_key_t key = k_spin_lock(&flist_lock);
    if (index < flist_count &&
        flist[index].created_timestamp == e->created_timestamp &&
        !memcmp(flist[index].writer_addr, e->writer_addr, 6)) {
        flist[index].cycle_count = records;
        flist[index].valid_flags |= STORAGE_FILE_COUNT_KNOWN;
    }
    k_spin_unlock(&flist_lock, key);
    *count = records;
    return 0;
}

static bool sparse_holds(uint8_t index, const struct storage_file_entry *e)
{
    return sparse.valid && sparse.index == index &&
           sparse.created == e->created_timestamp &&
           !memcmp(sparse.writer, e->writer_addr, sizeof(sparse.writer));
}

int storage_file_prepare(uint8_t index, const volatile bool *active,
                         bool (*progress)(void), uint32_t *count)
{
    struct storage_file_entry e;
    char path[sizeof(flist_path[0])];
    int ret = file_entry_get(index, &e, path);

    *count = 0;
    if (ret) {
        return ret;
    }
    if (!(e.valid_flags & STORAGE_FILE_DOWNLOADABLE)) {
        return -ENOENT;
    }
    if (index_built && entry_is_current_own(&e)) {
        /* storage_read_cycle() serves no cycle past the index capacity */
        *count = MIN(total_cycles, MAX_CYCLE_INDEX);
        return 0;
    }
    if (sparse_holds(index, &e)) {
        *count = sparse.count;
        return 0;
    }
    return scan_listed_file(index, &e, path, active, progress, count);
}

int storage_file_read_cycle(uint8_t index, uint32_t n, uint8_t *buf,
                            uint16_t buf_size, uint16_t *len)
{
    struct storage_file_entry e;
    char path[sizeof(flist_path[0])];
    struct fs_file_t file;
    uint8_t hdr[CYCLE_HEADER_SIZE_V2];
    int ret = file_entry_get(index, &e, path);

    *len = 0;
    if (ret) {
        return ret;
    }
    if (index_built && entry_is_current_own(&e)) {
        return storage_read_cycle(n, buf, buf_size, len);
    }

    k_mutex_lock(&sd_lock, K_FOREVER);
    if (!sparse_holds(index, &e) || n == 0 || n > sparse.count) {
        k_mutex_unlock(&sd_lock);
        return -EINVAL;
    }
    uint32_t offset = sparse.off[(n - 1) / sparse.stride];
    uint32_t walk = (n - 1) % sparse.stride;
    uint32_t rs = 0;

    if (n == sparse.next_n) {
        offset = sparse.next_off;   /* the record after the last one read */
        walk = 0;
    }

    ret = mount_sd();
    if (ret) {
        k_mutex_unlock(&sd_lock);
        return ret;
    }
    ret = open_listed_file(&file, path, &e);
    if (ret == 0) {
        /* Walk from the sparse entry to record n, then read it whole. */
        for (uint32_t i = 0; ret == 0 && i <= walk; i++) {
            ret = fs_seek(&file, offset, FS_SEEK_SET);
            if (ret == 0 && fs_read(&file, hdr, sizeof(hdr)) != sizeof(hdr)) {
                ret = -EIO;
            }
            if (ret == 0) {
                rs = record_size_of(hdr);
                ret = record_size_ok(rs) ? 0 : -EIO;
            }
            if (ret == 0 && i < walk) {
                offset += rs;
            }
        }
        if (ret == 0 && rs > buf_size) {
            ret = -ENOMEM;
        }
        if (ret == 0) {
            ret = fs_seek(&file, offset, FS_SEEK_SET);
        }
        if (ret == 0) {
            ret = (fs_read(&file, buf, rs) == (ssize_t)rs) ? 0 : -EIO;
        }
        fs_close(&file);
    }
    if (ret == 0) {
        sparse.next_n = n + 1;
        sparse.next_off = offset + rs;
    }
    unmount_sd();
    k_mutex_unlock(&sd_lock);
    if (ret == 0) {
        *len = (uint16_t)rs;
    }
    return ret;
}

#ifdef CONFIG_FLUXBOT_BENCH_SHELL
/*
 * Bench-only data file wipe, called by 'flux sd rmdata' (bench_shell.c).
 * Deletes fluxbot.dat and resets the in-RAM storage view — without the
 * resets, ensure_data_file()'s disappeared-file latch would mark storage
 * compromised instead of recreating. Then recreates a fresh file + empty
 * index via build_cycle_index() so the next cycle write takes the normal
 * indexed/verified path. Debug builds only — production has no delete
 * path by design.
 */
int storage_bench_rmdata(void)
{
    int ret = mount_sd();

    if (ret) {
        return ret;
    }

    ret = fs_unlink(DATA_FILE_PATH);
    if (ret == 0) {
        total_cycles = 0;
        index_built = false;
        had_valid_data_file = false;
        identity_known = false;
        storage_compromised = false;
        /* A deliberate wipe: forget the old file so the recreate is not
         * reported as a lost file. */
        alarm_marker_clear();
        ret = build_cycle_index();
    }

    unmount_sd();
    return ret;
}

/*
 * Bench-only data-file faults ('flux sd rm', 'flux sd corrupt-hdr'). Both leave
 * the in-RAM view and the marker alone, so the next boot sees exactly what a
 * card that lost or damaged its data file looks like. Reset after either.
 */
int storage_bench_rm(void)
{
    int ret = mount_sd();

    if (ret) {
        return ret;
    }
    ret = fs_unlink(DATA_FILE_PATH);
    unmount_sd();
    return ret;
}

int storage_bench_retime_header(uint32_t *new_ts)
{
    struct fs_file_t file;
    struct file_header hdr;
    int ret = mount_sd();

    if (ret) {
        return ret;
    }
    fs_file_t_init(&file);
    ret = fs_open(&file, DATA_FILE_PATH, FS_O_RDWR);
    if (ret == 0) {
        ret = fs_read(&file, &hdr, sizeof(hdr));
        if (ret == sizeof(hdr) && hdr.magic == FILE_MAGIC) {
            hdr.created_timestamp += 1;
            *new_ts = hdr.created_timestamp;
            ret = fs_seek(&file, 0, FS_SEEK_SET);
            if (ret == 0) {
                ret = fs_write(&file, &hdr, sizeof(hdr));
                ret = (ret == sizeof(hdr)) ? 0 : -EIO;
            }
        } else {
            ret = (ret < 0) ? ret : -EINVAL;
        }
        fs_close(&file);
    }
    unmount_sd();
    return ret;
}

#define CONVERT_TMP_PATH   MOUNT_POINT "/V3NEW.TMP"
#define CONVERT_CHUNK      512
static uint8_t convert_buf_a[CONVERT_CHUNK];
static uint8_t convert_buf_b[CONVERT_CHUNK];

/* Copy src (from its current position) to the end of dst. Returns the bytes
 * copied or a negative errno. */
static int convert_copy(struct fs_file_t *src, struct fs_file_t *dst)
{
    int total = 0;

    for (;;) {
        ssize_t n = fs_read(src, convert_buf_a, sizeof(convert_buf_a));
        if (n < 0) {
            return (int)n;
        }
        if (n == 0) {
            return total;
        }
        if (fs_write(dst, convert_buf_a, n) != n) {
            return -EIO;
        }
        total += n;
        power_feed_watchdog();
    }
}

/* Compare a from offset off_a with b from off_b, len bytes. 0 when equal. */
static int convert_compare(const char *path_a, off_t off_a,
                           const char *path_b, off_t off_b, int len)
{
    struct fs_file_t a, b;
    int ret;

    fs_file_t_init(&a);
    fs_file_t_init(&b);
    ret = fs_open(&a, path_a, FS_O_READ);
    if (ret) {
        return ret;
    }
    ret = fs_open(&b, path_b, FS_O_READ);
    if (ret) {
        fs_close(&a);
        return ret;
    }
    ret = fs_seek(&a, off_a, FS_SEEK_SET);
    if (ret == 0) {
        ret = fs_seek(&b, off_b, FS_SEEK_SET);
    }
    while (ret == 0 && len > 0) {
        int want = MIN(len, CONVERT_CHUNK);
        if (fs_read(&a, convert_buf_a, want) != want ||
            fs_read(&b, convert_buf_b, want) != want) {
            ret = -EIO;
        } else if (memcmp(convert_buf_a, convert_buf_b, want) != 0) {
            ret = -EBADMSG;
        }
        len -= want;
        power_feed_watchdog();
    }
    if (ret == 0 && fs_read(&b, convert_buf_b, 1) != 0) {
        ret = -EFBIG;   /* the copy is longer than the original */
    }
    fs_close(&a);
    fs_close(&b);
    return ret;
}

static int convert_v3_locked(uint32_t *bytes)
{
    struct fs_file_t src, dst;
    struct file_header v2, v3;
    char bak[sizeof(MOUNT_POINT "/V2BAK000.DAT")];
    struct fs_dirent dirent;
    int ret, copied;

    fs_file_t_init(&src);
    ret = fs_open(&src, DATA_FILE_PATH, FS_O_READ);
    if (ret) {
        return ret;
    }
    ret = read_header_bytes(&src, &v2);
    if (ret < 8 || v2.magic != FILE_MAGIC) {
        fs_close(&src);
        return (ret < 0) ? ret : -EINVAL;
    }
    if (v2.format_version == FILE_FORMAT_VERSION) {
        fs_close(&src);
        return -EALREADY;
    }
    if (v2.format_version != 2 || ret < FILE_HEADER_SIZE_V2) {
        fs_close(&src);
        return -EINVAL;
    }

    v3 = v2;    /* magic, firmware_version, device_id_hash, created_timestamp */
    v3.format_version = FILE_FORMAT_VERSION;
    storage_unit_addr(v3.writer_addr);
    v3.header_flags = (v2.created_timestamp >= RTC_MIN_VALID_TIMESTAMP)
                      ? FILE_HEADER_FLAG_RTC_SET : 0;

    (void)fs_unlink(CONVERT_TMP_PATH);
    fs_file_t_init(&dst);
    ret = fs_open(&dst, CONVERT_TMP_PATH, FS_O_CREATE | FS_O_RDWR);
    if (ret) {
        fs_close(&src);
        return ret;
    }
    ret = fs_seek(&src, FILE_HEADER_SIZE_V2, FS_SEEK_SET);
    if (ret == 0) {
        ret = (fs_write(&dst, &v3, sizeof(v3)) == sizeof(v3)) ? 0 : -EIO;
    }
    copied = (ret == 0) ? convert_copy(&src, &dst) : ret;
    fs_close(&src);
    ret = fs_sync(&dst);
    if (fs_close(&dst) && ret == 0) {
        ret = -EIO;
    }
    if (copied < 0 || ret) {
        LOG_ERR("convert-v3: copy failed (%d, %d); original untouched",
                copied, ret);
        (void)fs_unlink(CONVERT_TMP_PATH);
        return (copied < 0) ? copied : ret;
    }

    /* Read both back: the records must match byte for byte. */
    ret = convert_compare(DATA_FILE_PATH, FILE_HEADER_SIZE_V2,
                          CONVERT_TMP_PATH, sizeof(v3), copied);
    if (ret) {
        LOG_ERR("convert-v3: read-back compare failed (%d); original "
                "untouched", ret);
        (void)fs_unlink(CONVERT_TMP_PATH);
        return ret;
    }

    ret = -ENOSPC;
    for (int n = 0; n < 1000; n++) {
        snprintf(bak, sizeof(bak), MOUNT_POINT "/V2BAK%03d.DAT", n);
        if (fs_stat(bak, &dirent) == -ENOENT) {
            ret = 0;
            break;
        }
    }
    if (ret == 0) {
        ret = fs_rename(DATA_FILE_PATH, bak);
    }
    if (ret) {
        LOG_ERR("convert-v3: rename to the backup failed (%d); original "
                "untouched, V3NEW.TMP kept", ret);
        return ret;
    }
    ret = fs_rename(CONVERT_TMP_PATH, DATA_FILE_PATH);
    if (ret) {
        LOG_ERR("convert-v3: rename of V3NEW.TMP failed (%d); the original "
                "is %s", ret, bak);
        return ret;
    }
    LOG_INF("convert-v3: %d record bytes copied and compared; original kept "
            "as %s; adopted at the next IDLE index retry", copied, bak);
    *bytes = (uint32_t)copied;
    return 0;
}

int storage_bench_convert_v3(uint32_t *bytes)
{
    int ret;

    *bytes = 0;
    if (atomic_get(&card_swapped)) {
        return -ESTALE;
    }
    /* Held across the whole conversion so no storage op runs between the
     * copy and the renames (sd_lock is recursive; mount_sd takes it too). */
    k_mutex_lock(&sd_lock, K_FOREVER);
    ret = mount_sd();
    if (ret == 0) {
        ret = convert_v3_locked(bytes);
        unmount_sd();
    }
    k_mutex_unlock(&sd_lock);
    return ret;
}

/* A made-up static address (C0:FF:EE:00:00:01, LSB first) for the bench
 * copies which stand in for another unit's file. */
static const uint8_t bench_foreign_addr[6] = { 0x01, 0x00, 0x00, 0xEE, 0xFF, 0xC0 };
#define PARK_PATH  MOUNT_POINT "/PARKED.TMP"

/* Created time for a bench copy: above every file this unit has made, so
 * (writer, created) is new; not RTC time. */
static uint32_t bench_copy_created(void)
{
    uint32_t now = (uint32_t)rtc_get_timestamp();

    return MAX(now, alarm_df_max() + 1);
}

/* Write dst_path as src_path's v3 header (created_timestamp, and the writer
 * when foreign, rewritten) plus its first n records, copied unchanged with
 * their own CRCs. sd_lock and a mount held. Returns the records copied or a
 * negative errno; dst_path is removed on failure. */
static int bench_copy_records(const char *src_path, const char *dst_path,
                              uint32_t n, uint32_t repeat, bool foreign,
                              uint32_t created)
{
    struct fs_file_t src, dst;
    struct file_header h;
    uint32_t end = sizeof(h), records = 0;
    int ret, got;

    fs_file_t_init(&src);
    ret = fs_open(&src, src_path, FS_O_READ);
    if (ret) {
        return ret;
    }
    got = read_header_bytes(&src, &h);
    if (got < (int)sizeof(h) || h.magic != FILE_MAGIC ||
        h.format_version != FILE_FORMAT_VERSION) {
        fs_close(&src);
        return (got < 0) ? got : -EINVAL;
    }
    /* Find where record n ends. */
    while (records < n) {
        uint8_t hdr[CYCLE_HEADER_SIZE_V2];

        if (fs_seek(&src, end, FS_SEEK_SET) ||
            fs_read(&src, hdr, sizeof(hdr)) != sizeof(hdr) ||
            !record_size_ok(record_size_of(hdr))) {
            break;
        }
        end += record_size_of(hdr);
        records++;
    }
    h.created_timestamp = created;
    h.header_flags = 0;
    if (foreign) {
        memcpy(h.writer_addr, bench_foreign_addr, sizeof(h.writer_addr));
    }

    fs_file_t_init(&dst);
    ret = fs_open(&dst, dst_path, FS_O_CREATE | FS_O_RDWR);
    if (ret) {
        fs_close(&src);
        return ret;
    }
    ret = (fs_write(&dst, &h, sizeof(h)) == sizeof(h)) ? 0 : -EIO;
    /* repeat > 1 writes the same records again (a long file for the scan
     * timing; each record keeps its own CRC). */
    for (uint32_t r = 0; ret == 0 && r < repeat; r++) {
        ret = fs_seek(&src, sizeof(h), FS_SEEK_SET);
        for (uint32_t left = end - sizeof(h); ret == 0 && left > 0;) {
            int want = MIN(left, sizeof(convert_buf_a));

            if (fs_read(&src, convert_buf_a, want) != want ||
                fs_write(&dst, convert_buf_a, want) != want) {
                ret = -EIO;
            }
            left -= want;
            power_feed_watchdog();
        }
    }
    fs_close(&src);
    if (fs_sync(&dst) && ret == 0) {
        ret = -EIO;
    }
    if (fs_close(&dst) && ret == 0) {
        ret = -EIO;
    }
    if (ret) {
        (void)fs_unlink(dst_path);
        return ret;
    }
    return (int)(records * repeat);
}

int storage_bench_copy(bool lost, uint32_t n, uint32_t repeat, char *name)
{
    char path[ASIDE_PATH_LEN];
    struct fs_dirent dirent;
    int ret;

    name[0] = '\0';
    if (atomic_get(&card_swapped)) {
        return -ESTALE;
    }
    k_mutex_lock(&sd_lock, K_FOREVER);
    ret = mount_sd();
    if (ret == 0) {
        ret = -ENOSPC;
        for (int i = 0; i < 10000; i++) {
            snprintf(path, sizeof(path), MOUNT_POINT "/%s%04d.DAT",
                     lost ? "LOST" : "FRGN", i);
            if (fs_stat(path, &dirent) == -ENOENT) {
                ret = 0;
                break;
            }
        }
        if (ret == 0) {
            ret = bench_copy_records(DATA_FILE_PATH, path, n,
                                     MAX(repeat, 1U), !lost,
                                     bench_copy_created());
        }
        if (ret >= 0) {
            strcpy(name, path + sizeof(MOUNT_POINT));
            LOG_INF("bench copy: %d records of fluxbot.dat as %s", ret, name);
            rebuild_file_list();
        }
        unmount_sd();
    }
    k_mutex_unlock(&sd_lock);
    return ret;
}

int storage_bench_park(uint32_t n)
{
    struct fs_dirent dirent;
    int ret;

    if (atomic_get(&card_swapped)) {
        return -ESTALE;
    }
    k_mutex_lock(&sd_lock, K_FOREVER);
    ret = mount_sd();
    if (ret == 0) {
        if (fs_stat(PARK_PATH, &dirent) == 0) {
            ret = -EEXIST;
        } else {
            ret = fs_rename(DATA_FILE_PATH, PARK_PATH);
        }
        if (ret == 0) {
            /* Same created time as the real file, so the next storage op
             * takes the foreign-file path itself, not a card swap. */
            struct file_header h;
            struct fs_file_t f;

            fs_file_t_init(&f);
            ret = fs_open(&f, PARK_PATH, FS_O_READ);
            if (ret == 0) {
                ret = (read_header_bytes(&f, &h) == sizeof(h)) ? 0 : -EIO;
                fs_close(&f);
            }
            if (ret == 0) {
                ret = bench_copy_records(PARK_PATH, DATA_FILE_PATH, n, 1,
                                         true, h.created_timestamp);
            }
            if (ret < 0) {
                LOG_ERR("bench park: copy failed (%d); restoring fluxbot.dat",
                        ret);
                (void)fs_rename(PARK_PATH, DATA_FILE_PATH);
            } else {
                LOG_WRN("bench park: fluxbot.dat kept as PARKED.TMP; a foreign "
                        "copy of %d records is now fluxbot.dat", ret);
            }
        }
        unmount_sd();
    }
    k_mutex_unlock(&sd_lock);
    return ret;
}

int storage_bench_unpark(void)
{
    struct fs_dirent dirent;
    int ret;

    k_mutex_lock(&sd_lock, K_FOREVER);
    ret = mount_sd();
    if (ret == 0) {
        if (fs_stat(PARK_PATH, &dirent) != 0) {
            ret = -ENOENT;
        } else if (fs_stat(DATA_FILE_PATH, &dirent) == 0 &&
                   dirent.size > sizeof(struct file_header)) {
            /* Cycles were written to the new file: keep it, do it by hand. */
            ret = -ENOTEMPTY;
        } else {
            (void)fs_unlink(DATA_FILE_PATH);
            ret = fs_rename(PARK_PATH, DATA_FILE_PATH);
        }
        if (ret == 0) {
            LOG_WRN("bench unpark: PARKED.TMP is fluxbot.dat again; reset now");
        }
        unmount_sd();
    }
    k_mutex_unlock(&sd_lock);
    return ret;
}

int storage_bench_corrupt_header(void)
{
    struct fs_file_t file;
    const uint32_t bad_magic = 0xDEADBEEF;
    int ret = mount_sd();

    if (ret) {
        return ret;
    }
    fs_file_t_init(&file);
    ret = fs_open(&file, DATA_FILE_PATH, FS_O_RDWR);
    if (ret == 0) {
        ret = fs_write(&file, &bad_magic, sizeof(bad_magic));
        ret = (ret == sizeof(bad_magic)) ? 0 : -EIO;
        fs_close(&file);
    }
    unmount_sd();
    return ret;
}

/*
 * Bench-only card format ('flux sd mkfs'): write a fresh FAT volume on the
 * card (FatFS picks FAT32 above 2 GB). For cards a host formatted as exFAT
 * or NTFS, which this image cannot mount (fs_mount -19, FR_NO_FILESYSTEM).
 * Erases everything on the card. Refuses while anything holds a mount.
 */
int storage_bench_mkfs(void)
{
    int ret;

    k_mutex_lock(&sd_lock, K_FOREVER);
    if (mount_users > 0) {
        k_mutex_unlock(&sd_lock);
        return -EBUSY;
    }

    /* Same power-up sequence as mount_sd(). */
    power_sd_enable(true);
    (void)gpio_pin_configure_dt(&sd_cs, GPIO_OUTPUT_INACTIVE);
    k_sleep(K_MSEC(500));
    sd_bus_resume();

    /* The same "SD:" volume string fs_mount() hands FatFS. */
    ret = fs_mkfs(FS_FATFS, (uintptr_t)(mount_point.mnt_point + 1), NULL, 0);
    if (ret) {
        LOG_ERR("SD mkfs failed: %d", ret);
    } else {
        LOG_WRN("SD card formatted (FAT) — all previous contents erased");
    }

    sd_abort_mount();
    k_mutex_unlock(&sd_lock);
    return ret;
}

/*
 * Bench-only raw sector access, used by 'flux sd raw' / 'flux sd scan'
 * (bench_shell.c). Reads whole sectors through the disk layer with no
 * filesystem mount, so nothing on the card is written — for recovering
 * data the filesystem no longer points at. begin powers the card up the
 * same way mount_sd() does and holds sd_lock until end, which tears down
 * with sd_abort_mount(). begin refuses while a mount is held.
 */
int storage_bench_raw_begin(void)
{
    int ret;

    k_mutex_lock(&sd_lock, K_FOREVER);
    if (mount_users > 0) {
        k_mutex_unlock(&sd_lock);
        return -EBUSY;
    }

    power_sd_enable(true);
    (void)gpio_pin_configure_dt(&sd_cs, GPIO_OUTPUT_INACTIVE);
    k_sleep(K_MSEC(500));
    sd_bus_resume();

    ret = disk_access_ioctl("SD", DISK_IOCTL_CTRL_INIT, NULL);
    if (ret) {
        sd_abort_mount();
        k_mutex_unlock(&sd_lock);
    }
    return ret;
}

int storage_bench_raw_read(uint8_t *buf, uint32_t lba, uint32_t count)
{
    return disk_access_read("SD", buf, lba, count);
}

void storage_bench_raw_end(void)
{
    sd_abort_mount();
    k_mutex_unlock(&sd_lock);
}
#endif

/*
 * Storage thread entry point
 */
static void storage_thread_entry(void *p1, void *p2, void *p3)
{
    struct storage_msg msg;
    int ret;

    ARG_UNUSED(p1);
    ARG_UNUSED(p2);
    ARG_UNUSED(p3);

    LOG_INF("Storage thread started");

    /* Initialize ring buffer */
    memset(&ring, 0, sizeof(ring));

    while (1) {
        /* Wait for message */
        ret = k_msgq_get(&storage_msgq, &msg, K_FOREVER);
        if (ret) {
            continue;
        }

        /* One lock around the whole op: each case is a complete SD
         * session (mount → fs ops → unmount). The transfer workqueue
         * takes the same lock per cycle read, so reads interleave
         * between ops, never inside one. */
        k_mutex_lock(&sd_lock, K_FOREVER);

        switch (msg.op) {
        case STORAGE_OP_WRITE_CYCLE:
            ret = handle_write_cycle(msg.pending);
            /*
             * Notify main thread. Both outcomes (0 = written to SD,
             * 1 = buffered in RAM) mean the data is safe; serialize
             * failures are now synchronous at storage_queue_write().
             */
            main_on_save_complete(0);
            break;

        case STORAGE_OP_LOAD_CONFIG:
            ret = mount_sd();
            if (ret == 0) {
                /* Load into the storage thread's own buffer, never into
                 * app.config: if the caller timed out, a late completion
                 * must not write RAM config behind main's back.
                 * storage_load_config() copies it over on its own thread
                 * when its wait succeeds. */
                int lrc = config_load(&load_buf);
                if (lrc == 0 || lrc == -ENOENT) {
                    /* Load succeeded, or the file is genuinely absent:
                     * safe to write back (normalize, or create defaults). */
                    config_save(&load_buf);
                } else {
                    LOG_WRN("config load failed (%d); running on defaults, "
                            "file untouched", lrc);
                }
                unmount_sd();
                ret = lrc;   /* caller decides what -ENOENT means */
            }
            storage_complete(msg.seq, ret);
            break;

        case STORAGE_OP_SAVE_CONFIG:
            ret = mount_sd();
            if (ret == 0) {
                struct file_header hdr;
                /* Never write this card's RAM config onto a swapped card. */
                if (atomic_get(&card_swapped) ||
                    (read_data_file_header(&hdr) == 0 &&
                     card_identity_changed(&hdr, false))) {
                    LOG_WRN("Config save refused: card swapped, reload pending");
                    ret = -ESTALE;
                } else {
                    ret = config_save(msg.config);
                }
                unmount_sd();
            }
            storage_complete(msg.seq, ret);
            break;

        case STORAGE_OP_FLUSH:
            /* Try to mount and drain any buffered records, but only into a
             * file ensure_data_file() accepted, as handle_write_cycle()
             * does. A swapped card (-ESTALE), a refused v2 or foreign file
             * (-ENOTSUP) or a file it could not read or set aside keeps the
             * records in the ring. */
            ret = mount_sd();
            if (ret == 0) {
                if (ensure_data_file() == 0) {
                    drain_ring_buffer();
                }
                unmount_sd();
            }
            storage_complete(msg.seq, (ring.count > 0) ? -EIO : 0);
            break;

        case STORAGE_OP_BUILD_INDEX:
            /* The boot build (and any IDLE retry of it) lists the files. */
            if (!index_built) {
                file_list_dirty = true;
            }
            ret = build_cycle_index();
            storage_complete(msg.seq, ret);
            break;

        case STORAGE_OP_ADOPT_CARD:
            /* Forget the old card and rebuild the index from the new one;
             * ensure_data_file() inside the build adopts its identity and
             * the settings marker. Runs on this thread, so no write or
             * drain interleaves with the reset. */
            k_mutex_lock(&sd_lock, K_FOREVER);
            identity_known = false;
            index_built = false;
            total_cycles = 0;
            torn_offset = 0;
            ident_set(NULL, HDR_BAD);   /* 0x002A: no file until re-read */
            atomic_set(&card_swapped, 0);
            k_mutex_unlock(&sd_lock);
            file_list_dirty = true;
            ret = build_cycle_index();
            storage_complete(msg.seq, ret);
            break;

        case STORAGE_OP_NEW_DATA_FILE:
            ret = handle_new_data_file();
            storage_complete(msg.seq, ret);
            break;

        case STORAGE_OP_VERIFY_PRESENCE:
            verify_presence();
            /* Waiter ignores the result; pass 0. */
            storage_complete(msg.seq, 0);
            break;

        case STORAGE_OP_APPEND_CAL_LOG:
            ret = mount_sd();
            if (ret == 0) {
                struct fs_file_t f;
                struct fs_dirent ent;
                bool fresh = (fs_stat(CAL_LOG_PATH, &ent) != 0);

                fs_file_t_init(&f);
                ret = fs_open(&f, CAL_LOG_PATH,
                              FS_O_CREATE | FS_O_RDWR | FS_O_APPEND);
                if (ret == 0) {
                    ssize_t w = 0;
                    if (fresh) {
                        w = fs_write(&f, CAL_LOG_HEADER,
                                     strlen(CAL_LOG_HEADER));
                    }
                    if (w >= 0) {
                        w = fs_write(&f, cal_log_line, strlen(cal_log_line));
                    }
                    int sret = fs_sync(&f);
                    int cret = fs_close(&f);
                    ret = (w < 0) ? (int)w : (sret ? sret : cret);
                }
                if (ret) {
                    LOG_ERR("CALLOG.CSV append failed: %d", ret);
                }
                unmount_sd();
            }
            storage_complete(msg.seq, ret);
            break;

        case STORAGE_OP_BACKUP_CONFIG:
            ret = mount_sd();
            if (ret == 0) {
                fs_unlink("/SD:/config.txt.bak");
                ret = fs_rename("/SD:/config.txt", "/SD:/config.txt.bak");
                if (ret) {
                    LOG_WRN("Config backup rename failed: %d", ret);
                }
                unmount_sd();
            }
            storage_complete(msg.seq, ret);
            break;

        case STORAGE_OP_SHUTDOWN:
            /* Best-effort drain before shutdown, into an accepted file only
             * (see STORAGE_OP_FLUSH) */
            ret = mount_sd();
            if (ret == 0 && ensure_data_file() == 0) {
                drain_ring_buffer();
            }
            if (ring.count > 0) {
                LOG_WRN("Shutdown with %d cycles still in RAM buffer", ring.count);
                alarm_cycles_lost(ring.count);
            }
            unmount_sd();
            k_mutex_unlock(&sd_lock);
            storage_complete(msg.seq, 0);
            return;  /* Exit thread */
        }

        /* A file created or renamed aside, the boot index or a card
         * adoption: list the card's data files again (0x002C). */
        if (file_list_dirty) {
            rebuild_file_list();
        }
        k_mutex_unlock(&sd_lock);

        /* Feed watchdog during long operations */
        power_feed_watchdog();
    }
}

/*
 * Public API
 */
int storage_init(void)
{
    static bool storage_started = false;

    /* Guard against double-init (e.g., error recovery retry) */
    if (storage_started) {
        LOG_WRN("Storage already initialized, skipping");
        return 0;
    }

    /* Initialize ring buffer */
    memset(&ring, 0, sizeof(ring));

    /* SD power is gated off at boot (power.c inits it inactive). Suspend the SPI
     * bus now so its pins don't back-power the unpowered card before first mount. */
    if (device_is_ready(sd_spi)) {
        sd_bus_suspend();
    } else {
        LOG_WRN("SD SPI device not ready");
    }

    /* Start storage thread */
    k_thread_create(&storage_thread,
                    storage_stack,
                    K_THREAD_STACK_SIZEOF(storage_stack),
                    storage_thread_entry,
                    NULL, NULL, NULL,
                    STORAGE_PRIORITY,
                    0,
                    K_NO_WAIT);

    k_thread_name_set(&storage_thread, "storage");

    storage_started = true;
    LOG_INF("Storage initialized (RAM buffer: %d slots)", STORAGE_RAM_BUFFER_COUNT);
    return 0;
}

int storage_queue_write(struct cycle_data *cycle)
{
    struct pending_write *slot = NULL;

    for (int i = 0; i < ARRAY_SIZE(pending_writes); i++) {
        if (atomic_cas(&pending_writes[i].in_use, 0, 1)) {
            slot = &pending_writes[i];
            break;
        }
    }
    if (!slot) {
        LOG_ERR("No free write slot — cycle not queued");
        alarm_cycles_lost(1);
        return -ENOMEM;
    }

    size_t len = cycle_serialize(cycle, slot->data, sizeof(slot->data));
    if (len == 0) {
        LOG_ERR("Serialize failed — cycle not queued");
        atomic_set(&slot->in_use, 0);
        alarm_cycles_lost(1);
        return -EINVAL;
    }
    slot->len = (uint16_t)len;

    struct storage_msg msg = {
        .op = STORAGE_OP_WRITE_CYCLE,
        .seq = storage_next_seq(),   /* fire-and-forget: no waiter, but keep seqs unique */
        .pending = slot,
    };

    int ret = k_msgq_put(&storage_msgq, &msg, K_NO_WAIT);
    if (ret) {
        LOG_ERR("Storage queue put failed (%d) — cycle not queued", ret);
        atomic_set(&slot->in_use, 0);
        alarm_cycles_lost(1);
    }
    return ret;
}

/*
 * Wait for the blocking op tagged with my_seq to finish, then return its
 * result.
 *
 * storage_done_sem is anonymous and shared by every blocking op, so a give
 * can wake a waiter other than the op's originator (k_sem_give wakes the
 * highest-priority waiter), and a give left behind by a caller that already
 * timed out can be taken by the next waiter. The give is therefore only a
 * hint: the waiter checks its own result slot after every wake, and also
 * every STORAGE_WAIT_SLICE_MS, so a give taken by another waiter (main
 * thread and Bluetooth RX thread both blocked, e.g. a BLE config save during
 * a cycle save) only delays it by one slice instead of making it time out.
 *
 * On timeout we return -ETIMEDOUT. Callers that don't carry a result
 * (build_index, verify_presence) ignore the returned value and just use it
 * to wait for completion. storage_save_config() relies on the result: a BLE
 * config write fails when the card write fails.
 */
#define STORAGE_WAIT_SLICE_MS 20

static bool storage_result_for(uint32_t seq, int *result)
{
    bool found = false;
    k_spinlock_key_t key = k_spin_lock(&op_results_lock);
    const struct storage_op_result *slot = &op_results[seq % STORAGE_RESULT_SLOTS];

    if (slot->seq == seq) {
        *result = slot->result;
        found = true;
    }
    k_spin_unlock(&op_results_lock, key);
    return found;
}

static int storage_wait_seq(uint32_t my_seq, int64_t timeout_ms)
{
    int64_t deadline = k_uptime_get() + timeout_ms;
    int result;

    for (;;) {
        if (storage_result_for(my_seq, &result)) {
            return result;
        }
        int64_t remaining = deadline - k_uptime_get();
        if (remaining <= 0) {
            return -ETIMEDOUT;
        }
        /* Any give (ours, another op's, or a stale one) just re-checks the
         * slot; a give we drain on another waiter's behalf costs that waiter
         * at most one slice. */
        (void)k_sem_take(&storage_done_sem,
                         K_MSEC(MIN(remaining, STORAGE_WAIT_SLICE_MS)));
    }
}

int storage_flush(void)
{
    uint32_t my_seq = storage_next_seq();
    struct storage_msg msg = {
        .op = STORAGE_OP_FLUSH,
        .seq = my_seq,
    };

    if (k_msgq_put(&storage_msgq, &msg, K_NO_WAIT) != 0) {
        LOG_ERR("Storage queue full — flush not queued");
        return -EAGAIN;
    }
    return storage_wait_seq(my_seq, 30 * 1000);
}

int storage_load_config(void)
{
    uint32_t my_seq = storage_next_seq();
    struct storage_msg msg = {
        .op = STORAGE_OP_LOAD_CONFIG,
        .seq = my_seq,
    };

    if (k_msgq_put(&storage_msgq, &msg, K_NO_WAIT) != 0) {
        LOG_ERR("Storage queue full — config load not queued");
        return -EAGAIN;
    }
    int ret = storage_wait_seq(my_seq, 10 * 1000);
    if (ret == 0 || ret == -ENOENT) {
        /* Our own op completed (storage_wait_seq only returns its result
         * for my_seq), so load_buf holds what it read. */
        *main_get_config() = load_buf;
    }
    return ret;
}

int storage_save_config(const struct fluxbot_config *config)
{
    uint32_t my_seq = storage_next_seq();
    struct storage_msg msg = {
        .op = STORAGE_OP_SAVE_CONFIG,
        .seq = my_seq,
        .config = config,
    };

    if (k_msgq_put(&storage_msgq, &msg, K_NO_WAIT) != 0) {
        LOG_ERR("Storage queue full — config save not queued");
        return -EAGAIN;
    }
    return storage_wait_seq(my_seq, 10 * 1000);
}

int storage_append_cal_log(const char *line)
{
    k_mutex_lock(&cal_log_lock, K_FOREVER);
    strncpy(cal_log_line, line, sizeof(cal_log_line) - 1);
    cal_log_line[sizeof(cal_log_line) - 1] = '\0';

    uint32_t my_seq = storage_next_seq();
    struct storage_msg msg = { .op = STORAGE_OP_APPEND_CAL_LOG, .seq = my_seq };
    int ret;

    if (k_msgq_put(&storage_msgq, &msg, K_NO_WAIT) != 0) {
        LOG_ERR("Storage queue full — calibration log not queued");
        ret = -EAGAIN;
    } else {
        ret = storage_wait_seq(my_seq, 10 * 1000);
    }
    k_mutex_unlock(&cal_log_lock);
    return ret;
}

int storage_backup_config(void)
{
    uint32_t my_seq = storage_next_seq();
    struct storage_msg msg = { .op = STORAGE_OP_BACKUP_CONFIG, .seq = my_seq };

    if (k_msgq_put(&storage_msgq, &msg, K_NO_WAIT) != 0) {
        LOG_ERR("Storage queue full — config backup not queued");
        return -EAGAIN;
    }
    return storage_wait_seq(my_seq, 10 * 1000);
}

int storage_build_index(void)
{
    uint32_t my_seq = storage_next_seq();
    struct storage_msg msg = { .op = STORAGE_OP_BUILD_INDEX, .seq = my_seq };
    int ret = k_msgq_put(&storage_msgq, &msg, K_SECONDS(5));
    if (ret) {
        return ret;
    }
    return storage_wait_seq(my_seq, 30 * 1000);
}

int storage_adopt_swapped_card(void)
{
    uint32_t my_seq = storage_next_seq();
    struct storage_msg msg = { .op = STORAGE_OP_ADOPT_CARD, .seq = my_seq };
    int ret = k_msgq_put(&storage_msgq, &msg, K_SECONDS(5));
    if (ret) {
        return ret;
    }
    return storage_wait_seq(my_seq, 30 * 1000);
}

int storage_new_data_file(const struct fluxbot_config *config)
{
    if (atomic_get(&card_swapped)) {
        return -ESTALE;
    }
    if (!atomic_cas(&new_file_state, NEW_FILE_IDLE, NEW_FILE_QUEUED)) {
        return -EBUSY;
    }
    new_file_cfg = *config;

    uint32_t my_seq = storage_next_seq();
    struct storage_msg msg = { .op = STORAGE_OP_NEW_DATA_FILE, .seq = my_seq };

    if (k_msgq_put(&storage_msgq, &msg, K_NO_WAIT) != 0) {
        atomic_set(&new_file_state, NEW_FILE_IDLE);
        LOG_ERR("Storage queue full — new data file not queued");
        return -EAGAIN;
    }

    int ret = storage_wait_seq(my_seq, STORAGE_NEW_FILE_COMMIT_MS);

    if (ret != -ETIMEDOUT) {
        return ret;
    }
    if (atomic_cas(&new_file_state, NEW_FILE_QUEUED, NEW_FILE_CANCELLED)) {
        LOG_WRN("New data file: card not ready after %d ms, cancelled",
                STORAGE_NEW_FILE_COMMIT_MS);
        return -ECANCELED;
    }
    /* Committed (or just finished): the result is worth a little longer. */
    return storage_wait_seq(my_seq, STORAGE_NEW_FILE_FINISH_MS);
}

int storage_get_identity(struct storage_identity *out)
{
    if (atomic_get(&card_swapped)) {
        return -ESTALE;
    }
    k_spinlock_key_t key = k_spin_lock(&ident_lock);
    *out = ident_cache;
    k_spin_unlock(&ident_lock, key);
    return 0;
}

bool storage_card_swapped(void)
{
    return atomic_get(&card_swapped) != 0;
}

int storage_check_card_identity(void)
{
    struct file_header hdr;

    if (atomic_get(&card_swapped)) {
        return -ESTALE;
    }
    /* Caller holds a mount (refcounted); sd_lock keeps the header read
     * between the storage thread's complete ops. */
    k_mutex_lock(&sd_lock, K_FOREVER);
    bool changed = read_data_file_header(&hdr) == 0 &&
                   card_identity_changed(&hdr, false);
    k_mutex_unlock(&sd_lock);
    return changed ? -ESTALE : 0;
}

int storage_verify_presence(void)
{
    uint32_t my_seq = storage_next_seq();
    struct storage_msg msg = { .op = STORAGE_OP_VERIFY_PRESENCE, .seq = my_seq };
    int ret = k_msgq_put(&storage_msgq, &msg, K_SECONDS(5));
    if (ret) {
        return ret;
    }
    /* Op carries no result; wait only for completion. */
    (void)storage_wait_seq(my_seq, 10 * 1000);
    return 0;
}

bool storage_is_compromised(void)
{
    return storage_compromised;
}

bool storage_index_built(void)
{
    return index_built;
}

uint32_t storage_get_cycle_count(void)
{
    return total_cycles;
}

uint32_t storage_get_buffered_count(void)
{
    return ring.count;
}

uint32_t storage_get_last_collected(void)
{
    return main_get_config()->last_collected;
}

int storage_set_last_collected(uint32_t cycle_num)
{
    struct fluxbot_config *cfg = main_get_config();
    cfg->last_collected = cycle_num;
    /* Persist immediately. last_collected is not part of the cross-field
     * invariants, so the only failure is -EROFS (saves disabled), which
     * also rolled the value back. */
    return main_on_config_changed();
}

int storage_read_cycle(uint32_t cycle_num, uint8_t *buf, uint16_t buf_size,
                       uint16_t *len)
{
    *len = 0;

    if (atomic_get(&card_swapped)) {
        LOG_WRN("Cycle read refused: card swapped, reload pending");
        return -ESTALE;
    }

    if (!index_built) {
        LOG_ERR("Cycle index not built");
        return -ENOENT;
    }

    if (cycle_num == 0 || cycle_num > total_cycles) {
        LOG_ERR("Cycle %d out of range (total=%d)", cycle_num, total_cycles);
        return -EINVAL;
    }

    if (cycle_num > MAX_CYCLE_INDEX) {
        LOG_ERR("Cycle %d beyond index capacity (%d)", cycle_num,
                MAX_CYCLE_INDEX);
        return -EINVAL;
    }

    /* Hold the lock for the whole read so the storage thread can't
     * write (or unmount) between our seek and read. mount_sd() is
     * refcounted, so a transfer that already holds a mount session
     * just nests it. */
    k_mutex_lock(&sd_lock, K_FOREVER);

    int ret = mount_sd();
    if (ret) {
        k_mutex_unlock(&sd_lock);
        return ret;
    }

    struct fs_file_t file;
    fs_file_t_init(&file);
    ret = fs_open(&file, DATA_FILE_PATH, FS_O_READ);
    if (ret) {
        goto out_unmount;
    }

    /* Seek directly to cycle using index */
    uint32_t offset = cycle_offsets[cycle_num - 1];
    LOG_INF("Read cycle %d: index[%d] = offset %u", cycle_num, cycle_num - 1, offset);
    ret = fs_seek(&file, offset, FS_SEEK_SET);
    if (ret) {
        goto out_close;
    }

    /* Read header to determine record size — start with v2 prefix */
    uint8_t hdr[CYCLE_HEADER_SIZE_V3];
    ret = fs_read(&file, hdr, CYCLE_HEADER_SIZE_V2);
    if (ret != CYCLE_HEADER_SIZE_V2) {
        ret = -EIO;
        goto out_close;
    }

    uint16_t baseline_count = hdr[4] | (hdr[5] << 8);
    uint16_t burst_count    = hdr[6] | (hdr[7] << 8);
    uint32_t header_size;
    if (hdr[9] & CYCLE_EXT_FLAG_V4) {
        header_size = CYCLE_HEADER_SIZE_V4;
    } else if (hdr[9] & CYCLE_EXT_FLAG_V3) {
        header_size = CYCLE_HEADER_SIZE_V3;
    } else {
        header_size = CYCLE_HEADER_SIZE_V2;
    }

    uint32_t record_size = header_size
                         + (baseline_count * sizeof(struct sample_record))
                         + (burst_count    * sizeof(struct sample_record))
                         + 4;

    if (record_size > buf_size) {
        LOG_ERR("Cycle %d record too large: %d", cycle_num, record_size);
        ret = -ENOMEM;
        goto out_close;
    }

    /* Seek back and read full record into the caller's buffer */
    fs_seek(&file, offset, FS_SEEK_SET);
    ret = fs_read(&file, buf, record_size);
    fs_close(&file);
    unmount_sd();
    k_mutex_unlock(&sd_lock);

    if (ret != (int)record_size) {
        return -EIO;
    }

    *len = record_size;
    return 0;

out_close:
    fs_close(&file);
out_unmount:
    unmount_sd();
    k_mutex_unlock(&sd_lock);
    return ret;
}

bool storage_verify_power_off(void)
{
    /*
     * Attempt to mount the SD card WITHOUT enabling power.
     * If mount fails, the MOSFET is correctly cutting power.
     * Uses storage's own mount_point (no extra FATFS needed).
     */
    k_mutex_lock(&sd_lock, K_FOREVER);
    if (mount_users > 0) {
        LOG_ERR("verify_power_off: SD still mounted (%d users) — cannot verify", mount_users);
        k_mutex_unlock(&sd_lock);
        return false;  /* FAIL — cannot verify power-off while mounted */
    }
    int ret = fs_mount(&mount_point);
    if (ret) {
        k_mutex_unlock(&sd_lock);
        LOG_INF("Power-off verify: mount failed (%d) — SD power is OFF", ret);
        return true;  /* PASS */
    }

    LOG_WRN("Power-off verify: mount succeeded — MOSFET not switching!");
    fs_unmount(&mount_point);
    k_mutex_unlock(&sd_lock);
    return false;  /* FAIL */
}

void storage_shutdown(void)
{
    uint32_t my_seq = storage_next_seq();
    struct storage_msg msg = {
        .op = STORAGE_OP_SHUTDOWN,
        .seq = my_seq,
    };

    if (k_msgq_put(&storage_msgq, &msg, K_NO_WAIT) != 0) {
        LOG_ERR("Storage queue full — shutdown op not queued");
        return;
    }
    (void)storage_wait_seq(my_seq, 10 * 1000);
}
