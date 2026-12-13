/* SPDX-License-Identifier: MIT */
/*
 * Fluxbot - Storage Module Interface
 * SD card operations with RAM ring buffer for failure recovery.
 *
 * All SD card I/O runs in a separate low-priority thread.
 * If the SD card is unavailable, cycle data is buffered in RAM
 * (up to STORAGE_RAM_BUFFER_COUNT cycles) and written on the
 * next successful mount.
 */

#ifndef FLUXBOT_STORAGE_H
#define FLUXBOT_STORAGE_H

#include <stdbool.h>
#include <stdint.h>
#include <zephyr/sys/util.h>

/* Forward declarations */
struct cycle_data;
struct fluxbot_config;

/*
 * Maximum cycles buffered in RAM when SD is unavailable.
 * Each slot holds one serialized v4 cycle record: 13-byte header +
 * 13 bytes per sample + 4-byte CRC. Worst case is CYCLE_RECORD_SIZE
 * (250 + 250 samples = 6517 bytes); the default schedule (50 baseline
 * + 100 burst samples) writes 1967 bytes. At 5 slots and the default
 * 60 min wake the device can buffer ~5 hours of SD card failures
 * before overwriting the oldest record.
 */
#define STORAGE_RAM_BUFFER_COUNT    5

/*
 * Initialize storage subsystem and start storage thread.
 * Returns 0 on success, negative errno on failure.
 */
int storage_init(void);

/*
 * Queue a cycle for writing to SD card.
 * The cycle data is serialized (copied) immediately by the
 * storage thread, so the caller may reuse the cycle_data struct
 * after receiving EVENT_SAVE_COMPLETE.
 *
 * Returns 0 on success, negative errno if the message queue is full.
 */
int storage_queue_write(struct cycle_data *cycle);

/*
 * Flush pending writes and sync to disk.
 * Blocks until complete (up to 30 seconds).
 * Returns 0 on success, negative errno on failure.
 */
int storage_flush(void);

/*
 * Load config from SD card (config.txt).
 * Handles SD power, mount/unmount internally.
 * Blocks until complete (up to 10 seconds).
 * Returns 0 on success, -ENOENT if config.txt is genuinely absent (a fresh
 * defaults file was written back in both cases), or the config_load()
 * errno on a corrupt/unreadable file, or the mount errno if the SD never
 * mounted. Config.txt is left untouched whenever the return is neither
 * 0 nor -ENOENT.
 */
int storage_load_config(void);

/*
 * Save config to SD card (config.txt).
 * Handles SD mount/unmount internally.
 * Blocks until complete (up to 10 seconds).
 * Returns 0 on success, negative errno on failure.
 */
int storage_save_config(const struct fluxbot_config *config);

/*
 * Backup config.txt to config.txt.bak on SD card.
 * Used before resetting to defaults on corrupt config.
 * Blocks until complete (up to 10 seconds).
 * Returns 0 on success, negative errno on failure.
 */
int storage_backup_config(void);

/*
 * Append one text line (with its newline) to CALLOG.CSV on the card,
 * creating the file with a header line first if it does not exist.
 * Blocks until the storage thread has written it (10 s timeout).
 */
int storage_append_cal_log(const char *line);

/*
 * Build the cycle index for O(1) random access via storage_read_cycle().
 * Scans the data file and records the file offset of every cycle record.
 * Must be called (once) before storage_read_cycle() is used.
 * Blocks until complete (up to 30 seconds).
 * Returns 0 on success (including if the index was already built this
 * session), or the mount/scan errno on failure.
 */
int storage_build_index(void);

/* True once build_cycle_index() has scanned the data file this session. */
bool storage_index_built(void);

/*
 * Mount the SD, open the data file, confirm header magic, then unmount.
 * Sets the compromised flag on any failure (visible via
 * storage_is_compromised()). Intended to be called once on each IDLE
 * entry so a file disappearance is caught before the next cycle save.
 * Blocks until complete (up to 10 seconds).
 * Returns 0 on success, negative errno if the queue is full.
 * Also notices a swapped card (a valid data file with a different
 * created_timestamp), see storage_card_swapped().
 */
int storage_verify_presence(void);

/*
 * True once a storage op has seen a different data file from the one
 * adopted this boot (a card swapped while powered). While set, cycle
 * writes stay in the RAM ring, config saves return -ESTALE and cycle reads
 * are refused, until storage_adopt_swapped_card().
 */
bool storage_card_swapped(void);

/*
 * Adopt the new card: forget the old identity, rebuild the cycle index
 * from the new data file and clear storage_card_swapped(). The caller
 * then reloads config. Blocks until complete (up to 30 seconds); returns
 * the index build result.
 */
int storage_adopt_swapped_card(void);

/*
 * Archive the current data file as ARCHnnnn.DAT and start a new, empty one
 * (characteristic 0x002E). Cycles held in the RAM ring go to the old file
 * first, and config is saved with last_collected 0. A file with no cycles is
 * kept as it is and the call succeeds.
 *
 * Blocks the caller for at most STORAGE_NEW_FILE_COMMIT_MS +
 * STORAGE_NEW_FILE_FINISH_MS. Returns 0 once the new file exists and is
 * listed, or:
 *   -EBUSY      an earlier request is still finishing; nothing changed
 *   -ESTALE     the card was swapped; nothing changed
 *   -EMLINK     the 0x002C list is full; nothing changed
 *   -ECANCELED  the card was not ready in time; no new file will appear
 *   -ETIMEDOUT  past the commit point: the new file may still appear
 *   other       not done (see the log)
 */
#define STORAGE_NEW_FILE_COMMIT_MS 8000
#define STORAGE_NEW_FILE_FINISH_MS 4000
int storage_new_data_file(const struct fluxbot_config *config);

/* True when the 0x002C list holds STORAGE_FILE_LIST_MAX files, so an archive
 * could not be listed. Reads the cached list, never the card. */
bool storage_file_list_full(void);

/*
 * Unit and data-file identity (characteristic 0x002A), cached in RAM by
 * the storage thread whenever it adopts, creates or refuses a data file.
 * file_version: 0 no card or no data file adopted, 3 a v3 file, any other
 * value the version of a file which needs conversion (0xFF for a header
 * which says 0). A field whose valid_flags bit is clear is zero.
 */
#define STORAGE_IDENT_FILE_VALID   BIT(0)  /* writer, created time, id hash */
#define STORAGE_IDENT_CREATED_RTC  BIT(1)  /* created time from a set RTC */
#define STORAGE_IDENT_SETTINGS     BIT(2)  /* settings_hash recorded */
#define STORAGE_IDENT_SINCE        BIT(3)  /* settings_since recorded */
#define STORAGE_IDENT_SINCE_RTC    BIT(4)  /* settings_since from a set RTC */
#define STORAGE_IDENT_GEOMETRY     BIT(5)  /* geometry_source reported */

struct storage_identity {
    uint8_t  file_version;
    uint8_t  valid_flags;
    uint8_t  writer_addr[6];      /* LSB first, as bt_addr_t */
    uint32_t created_timestamp;
    uint32_t device_id_hash;
};

/* Copy the cached identity; -ESTALE while a card swap is pending. Safe from
 * the BT RX thread (no SD access). */
int storage_get_identity(struct storage_identity *out);

/* The unit's own BLE static address, LSB first (from FICR). */
void storage_unit_addr(uint8_t addr[6]);

/*
 * Data files on the card (characteristic 0x002C), cached in RAM by the
 * storage thread after the boot index, a card adoption, a file creation and
 * a rename; never read from the card on a GATT read. The current
 * fluxbot.dat is listed first; then every other *.DAT in the root, up to
 * STORAGE_FILE_LIST_MAX. An entry's position in the list is its index.
 */
#define STORAGE_FILE_LIST_MAX      16
#define STORAGE_FILE_LIST_TRUNCATED BIT(0)   /* list_flags: more files exist */

#define STORAGE_FILE_KIND_CURRENT  0   /* fluxbot.dat */
#define STORAGE_FILE_KIND_LOST     1   /* LOSTnnnn.DAT */
#define STORAGE_FILE_KIND_FOREIGN  2   /* FRGNnnnn.DAT */
#define STORAGE_FILE_KIND_V2BAK    3   /* V2BAKnnn.DAT */
#define STORAGE_FILE_KIND_OTHER    4   /* any other *.DAT */
#define STORAGE_FILE_KIND_ARCHIVE  5   /* ARCHnnnn.DAT, archived on request */

#define STORAGE_FILE_IDENTITY      BIT(0)  /* v3 header: writer, created time */
#define STORAGE_FILE_CREATED_RTC   BIT(1)  /* created time from a set RTC */
#define STORAGE_FILE_COUNT_KNOWN   BIT(2)  /* cycle_count */
#define STORAGE_FILE_DOWNLOADABLE  BIT(3)  /* served by the 9-byte request */

struct storage_file_entry {
    uint8_t  kind;
    uint16_t number;              /* digits of the name; 0 for kinds 0, 4 */
    uint8_t  file_version;        /* header format_version, 0 if unreadable */
    uint8_t  valid_flags;
    uint8_t  writer_addr[6];      /* LSB first */
    uint32_t created_timestamp;
    uint32_t cycle_count;
    uint32_t file_size;
};

/* Copy the cached list (out holds STORAGE_FILE_LIST_MAX entries); -ESTALE
 * while a card swap is pending. Safe from the BT RX thread. The current
 * file's count and size are read live from the main index. */
int storage_get_file_list(struct storage_file_entry *out, uint8_t *count,
                          uint8_t *list_flags);

/* One entry of the cached list: 0, -ENOENT for an index not in the list,
 * or -ESTALE while a card swap is pending. */
int storage_get_file_entry(uint8_t index, struct storage_file_entry *out);

/*
 * Prepare list entry index for reads by storage_file_read_cycle() (the BLE
 * transfer workqueue). The unit's own current file uses the main index;
 * any other file is scanned once into a sparse index (every 64th record
 * start, one file at a time) and its count stored in the list entry.
 * During a scan, *active is checked between records and progress() is
 * called between batches of records with the SD lock released; either
 * returning false stops the scan (-ECANCELED). *count gets the file's
 * cycle count. Returns 0, -ENOENT (not in the list, not downloadable or
 * changed on the card), -ESTALE (card swapped) or an I/O errno.
 */
int storage_file_prepare(uint8_t index, const volatile bool *active,
                         bool (*progress)(void), uint32_t *count);

/* Read cycle n (from 1) of a prepared list entry. As storage_read_cycle(). */
int storage_file_read_cycle(uint8_t index, uint32_t n, uint8_t *buf,
                            uint16_t buf_size, uint16_t *len);

/*
 * For a caller which already holds a mount (the BLE transfer): -ESTALE if
 * the card on the bus is not the adopted one (and latches
 * storage_card_swapped()), else 0.
 */
int storage_check_card_identity(void);

/*
 * True if storage integrity is currently lost. Set when a previously-valid
 * data file disappears, the post-write read-back fails, or the IDLE verify
 * fails. Cleared automatically when a subsequent successful verify confirms
 * storage is healthy again, and on reboot. Callers OR STATUS_SD_ERROR into
 * the per-cycle status flags when true so the alarm surfaces via BLE.
 */
bool storage_is_compromised(void);

/*
 * Get total number of cycles written to SD.
 */
uint32_t storage_get_cycle_count(void);

/*
 * Get number of cycles currently buffered in RAM
 * (waiting for SD write).
 */
uint32_t storage_get_buffered_count(void);

/*
 * Get the cycle number of the last collected (downloaded) cycle.
 */
uint32_t storage_get_last_collected(void);

/*
 * Set the last collected cycle number (updated after BLE download).
 */
int storage_set_last_collected(uint32_t cycle_num);

/*
 * Read one cycle record into the caller's buffer.
 *
 * Safe to call from any thread: SD access is serialized internally and
 * the mount is refcounted, so callers holding a storage_mount() session
 * (e.g. the BLE transfer batch) nest cleanly.
 *
 * Returns 0 on success (len set to the record size), negative errno on
 * failure (-ENOMEM if the record exceeds buf_size).
 */
int storage_read_cycle(uint32_t cycle_num, uint8_t *buf, uint16_t buf_size,
                       uint16_t *len);

/*
 * Public mount/unmount for bulk-read callers (e.g. BLE transfer).
 * Refcounted: storage-thread operations that mount/unmount between a
 * caller's mount/unmount pair will NOT cut SD power. Every mount must
 * be balanced by exactly one unmount.
 */
int storage_mount(void);
int storage_unmount(void);

/*
 * Verify SD power is off by attempting mount without enabling power.
 * Returns true if mount fails (PASS — power is off).
 * Returns false if mount succeeds (FAIL — MOSFET not switching).
 */
bool storage_verify_power_off(void);

/*
 * Graceful shutdown: flush, unmount, stop thread.
 * Blocks until complete.
 */
void storage_shutdown(void);

#ifdef CONFIG_FLUXBOT_BENCH_SHELL
/*
 * Bench fault injection flags, armed by 'flux inject ...' (bench_shell.c).
 * One-shot: each flag clears itself at the point its injection fires.
 *
 *   storage_inject_mount_fail: next mount_sd() runs real card init, then
 *     reports the fs_mount step as failed, exercising sd_abort_mount().
 *   storage_inject_torn_write: next cycle write leaves half the record on
 *     disk and takes the truncate-failed branch (compromised latch
 *     + reboot index stop).
 *
 * Debug builds only — the flags and their checks do not exist in
 * production images.
 */
extern bool storage_inject_mount_fail;
extern bool storage_inject_torn_write;
extern bool storage_inject_verify_fail;  /* next post-write read-back fails */
/* Not one-shot: while set, this unit's own v3 data file is refused as if
 * it were another unit's file whose rename failed (never renamed; cycles
 * stay in the RAM ring). Cleared by
 * 'flux inject refuse-file off' or a reset. */
extern bool storage_inject_refuse_file;
/* One-shot: the next new-data-file request stalls for 12 s before its
 * commit point (the caller cancels at 8 s) or 16 s after it (the caller
 * gives up at 12 s and the file appears later). 0 = off. */
#define STORAGE_INJECT_SLOW_BEFORE_COMMIT 1
#define STORAGE_INJECT_SLOW_AFTER_COMMIT  2
extern uint8_t storage_inject_new_file_slow;

/*
 * Bench-only data file wipe ('flux sd rmdata'): delete fluxbot.dat, reset
 * the in-RAM storage view, recreate a fresh file + empty index.
 */
int storage_bench_rmdata(void);

/*
 * Bench-only data-file faults: 'flux sd rm' deletes fluxbot.dat without
 * recreating it; 'flux sd corrupt-hdr' overwrites its header magic. Neither
 * touches the in-RAM view or the data-file marker; reset afterwards to see
 * what the next boot does.
 */
int storage_bench_rm(void);
int storage_bench_corrupt_header(void);
/*
 * Bench-only card-swap stand-in: 'flux sd retime-hdr' adds 1 s to the data
 * file's created_timestamp, so the next storage op sees a different file
 * on the same card (swap detection, ATT 0x81, reload). Writes the new
 * value to *new_ts.
 */
int storage_bench_retime_header(uint32_t *new_ts);

/*
 * Bench-only one-time conversion of a v2 data file ('flux sd convert-v3'):
 * writes V3NEW.TMP (the v3 header with this unit as writer, then every byte
 * after the v2 header), compares it with the original, then renames
 * fluxbot.dat to the first free V2BAKnnn.DAT and V3NEW.TMP to fluxbot.dat.
 * The next IDLE index retry adopts it. Returns 0, -EALREADY for a file
 * which is already v3, -EINVAL for one which is not a v2 FLUX file, or a
 * negative errno; *bytes gets the copied record bytes.
 */
int storage_bench_convert_v3(uint32_t *bytes);

/*
 * Bench-only copies for the multi-file download check ('flux sd copy'):
 * the 24-byte header and the first n records of fluxbot.dat to the first
 * free LOSTnnnn.DAT (lost true) or FRGNnnnn.DAT, with created_timestamp
 * rewritten (above the unit's highest, so it is a distinct file) and, for
 * FRGN, writer_addr set to a made-up static address; with repeat > 1 the n
 * records are written repeat times (a long file for the scan timing).
 * fluxbot.dat is only read. name gets the new file's name (13 bytes).
 */
int storage_bench_copy(bool lost, uint32_t n, uint32_t repeat, char *name);

/*
 * Bench-only check of the FRGN rename ('flux sd park' / 'flux sd unpark'):
 * park renames fluxbot.dat to PARKED.TMP and writes a new fluxbot.dat from
 * its header (writer rewritten to the made-up address) and first n records,
 * so the next storage op sees a foreign file and renames it aside. unpark
 * deletes fluxbot.dat only if it holds no records, then renames PARKED.TMP
 * back. Both need no link up; reset after unpark.
 */
int storage_bench_park(uint32_t n);
int storage_bench_unpark(void);

/*
 * Bench-only card format ('flux sd mkfs'): fresh FAT volume on the card, for
 * cards a host formatted as exFAT/NTFS (mount -19). Erases the card.
 */
int storage_bench_mkfs(void);

/*
 * Bench-only raw sector access ('flux sd raw' / 'flux sd scan'): begin
 * powers the card and holds the SD lock (-EBUSY while a mount is held),
 * read fetches count 512-byte sectors from lba without mounting, end
 * powers down and releases. Every successful begin needs one end.
 */
int storage_bench_raw_begin(void);
int storage_bench_raw_read(uint8_t *buf, uint32_t lba, uint32_t count);
void storage_bench_raw_end(void);
#endif

#endif /* FLUXBOT_STORAGE_H */
