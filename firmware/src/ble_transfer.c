/* SPDX-License-Identifier: MIT */
/*
 * Fluxbot - BLE Cycle Data Transfer
 *
 * The transfer handler MUST run on a dedicated workqueue, not the
 * system workqueue. The SoftDevice Controller processes TX completion
 * events on the system wq; blocking it (via inter-chunk k_sleep)
 * prevents buffer recycling and causes bt_gatt_notify() to return
 * -ENOMEM indefinitely.
 */

#include <zephyr/kernel.h>
#include <zephyr/logging/log.h>
#include <zephyr/bluetooth/bluetooth.h>
#include <zephyr/bluetooth/conn.h>
#include <zephyr/bluetooth/gatt.h>
#include <string.h>

#include "ble_transfer.h"
#include "cycle.h"
#include "storage.h"
#include "app_event.h"

LOG_MODULE_REGISTER(ble_xfer, LOG_LEVEL_INF);

/*
 * Transfer chunk format, header v1 (the 4-byte Cycle Request, current file):
 *   Byte 0:   Flags (bit0=first, bit1=last chunk of cycle, bit2=more cycles)
 *   Byte 1-2: Cycle number (uint16)
 *   Byte 3-4: Chunk offset (uint16)
 *   Byte 5-6: Chunk length (uint16)
 *   Byte 7+:  Data
 * Header v2 (the 9-byte Cycle Request, any listed data file):
 *   Byte 0:   Flags (as v1)
 *   Byte 1:   File list index, echoing the request
 *   Byte 2-5: Cycle number (uint32)
 *   Byte 6-7: Chunk offset (uint16)
 *   Byte 8-9: Chunk length (uint16)
 *   Byte 10+: Data
 * Under v2 only, two header-only notifications (len 0, cycle 0, offset 0):
 * flags 0x00 is the end marker (the transfer ended other than on a record's
 * last chunk with bit 2 clear) and flags 0x04 a keep-alive while a file is
 * scanned before its first chunk.
 */
#define CHUNK_HEADER_SIZE       7
#define CHUNK_HEADER_SIZE_V2    10
#define CHUNK_HEADER_MAX        CHUNK_HEADER_SIZE_V2
#define CHUNK_FLAG_FIRST        BIT(0)
#define CHUNK_FLAG_LAST         BIT(1)
#define CHUNK_FLAG_MORE_CYCLES  BIT(2)
#define DEFAULT_MTU             23      /* Minimum BLE MTU */
#define KEEPALIVE_MS            5000    /* contract: at least every 10 s */

/* Dedicated workqueue for data transfer — must NOT run on the system
 * workqueue because the SoftDevice Controller processes TX completion
 * events there.  Blocking it prevents buffer recycling and causes
 * bt_gatt_notify() to return -ENOMEM indefinitely. */
#define TRANSFER_STACK_SIZE 2048
#define TRANSFER_PRIORITY   K_PRIO_PREEMPT(10)
K_THREAD_STACK_DEFINE(transfer_stack, TRANSFER_STACK_SIZE);
static struct k_work_q transfer_wq;
static bool transfer_wq_started;

static struct {
    bool active;
    bool v2;                /* 9-byte request: header v2, file `index` */
    uint8_t index;
    uint32_t start_cycle;
    uint32_t end_cycle;
    uint32_t current_cycle;
    uint16_t chunk_offset;
    uint8_t  cycle_buf[CYCLE_RECORD_SIZE]; /* Current cycle serialized data */
    uint16_t cycle_len;
    /* BLE handles captured at transfer start. conn is ref-held for the
     * life of the transfer (bt_conn_ref in ble_transfer_start) and released
     * exactly once by transfer_release_conn() on completion or abort, so the
     * pointer can't dangle mid-transfer. send_chunk() snapshots and takes its
     * own short-lived ref before each notify. */
    struct bt_conn *conn;
    const struct bt_gatt_attr *attr;
} transfer;

/*
 * Release the transfer's own connection reference.
 *
 * The transfer holds its own bt_conn_ref (taken in ble_transfer_start),
 * independent of the service's current_conn ref. This is the single place
 * that ref is dropped; it covers both normal completion (from the work
 * handler's cleanup) and abort (from ble_transfer_abort). It atomically
 * claims transfer.conn so concurrent callers on the transfer workqueue and
 * the BT RX thread can't double-unref.
 */
static void transfer_release_conn(void)
{
    struct bt_conn *conn;
    unsigned int key = irq_lock();
    conn = transfer.conn;
    transfer.conn = NULL;
    irq_unlock(key);

    transfer.attr = NULL;
    if (conn) {
        bt_conn_unref(conn);
    }
}

/*
 * Send one chunk of cycle data via BLE notification.
 * chunk_len is already sized to the MTU by the caller (one MTU read per
 * chunk), so this does not re-read the MTU.
 * Returns number of data bytes sent, or negative errno.
 */
static int send_chunk(uint32_t cycle_num, uint8_t flags,
                      const uint8_t *data, uint16_t data_offset,
                      uint16_t chunk_len)
{
    /* Snapshot conn and attr atomically and take our own ref on the conn so
     * it stays alive across bt_gatt_notify() even if abort (BT RX thread)
     * and disconnect drop the transfer and service refs concurrently. Use
     * the LOCALS for the notify, never the globals; unref on every path. */
    struct bt_conn *conn;
    const struct bt_gatt_attr *attr;
    unsigned int key = irq_lock();
    conn = transfer.conn;
    attr = transfer.attr;
    if (conn) {
        bt_conn_ref(conn);
    }
    irq_unlock(key);
    if (!conn || !attr) {
        if (conn) {
            bt_conn_unref(conn);
        }
        return -ENOTCONN;
    }

    /* Build chunk packet (both headers little-endian; the SoC is LE) */
    uint8_t chunk_buf[247];  /* Max ATT payload */
    uint16_t hdr_len;

    chunk_buf[0] = flags;
    if (transfer.v2) {
        chunk_buf[1] = transfer.index;
        memcpy(&chunk_buf[2], &cycle_num, 4);
        memcpy(&chunk_buf[6], &data_offset, 2);
        memcpy(&chunk_buf[8], &chunk_len, 2);
        hdr_len = CHUNK_HEADER_SIZE_V2;
    } else {
        uint16_t cycle16 = (uint16_t)cycle_num;

        memcpy(&chunk_buf[1], &cycle16, 2);
        memcpy(&chunk_buf[3], &data_offset, 2);
        memcpy(&chunk_buf[5], &chunk_len, 2);
        hdr_len = CHUNK_HEADER_SIZE;
    }
    if (chunk_len > 0) {
        memcpy(&chunk_buf[hdr_len], &data[data_offset], chunk_len);
    }

    /* Retry on -ENOMEM: TX buffer pool temporarily full. */
    int err = 0;
    for (int attempt = 0; attempt < 40; attempt++) {
        err = bt_gatt_notify(conn, attr, chunk_buf, hdr_len + chunk_len);
        if (err != -ENOMEM) {
            break;
        }
        k_sleep(K_MSEC(50));
        if (!transfer.conn) {
            err = -ENOTCONN;
            break;
        }
    }

    bt_conn_unref(conn);

    if (err) {
        if (err != -ENOTCONN) {
            LOG_ERR("Notify failed: %d (40 retries exhausted)", err);
        }
        return err;
    }

    return (int)chunk_len;
}

/* Header-only v2 notification: the end marker (flags 0) or a keep-alive. */
static void send_header_only(uint8_t flags)
{
    (void)send_chunk(0, flags, NULL, 0, 0);
}

/* Called by the file scan between batches, with the SD lock released: keep
 * the idle timeout and the app's chunk timeout alive, and say whether to
 * go on. */
static int64_t last_keepalive;

static bool scan_progress(void)
{
    if (!transfer.active || !transfer.conn) {
        return false;
    }
    main_post_event(EVENT_BLE_ACTIVITY);
    if (k_uptime_get() - last_keepalive >= KEEPALIVE_MS) {
        send_header_only(CHUNK_FLAG_MORE_CYCLES);
        last_keepalive = k_uptime_get();
    }
    return transfer.active;
}

/*
 * Transfer work handler.
 * Runs in the dedicated transfer workqueue. Reads cycles from storage
 * and sends them as chunked notifications.
 */
static void transfer_work_handler(struct k_work *work)
{
    ARG_UNUSED(work);

    bool mounted = false;
    bool finished = false;     /* ended on a last chunk with bit 2 clear */

    /* Our own ref on the connection for the MTU reads: abort (BT RX
     * thread) can clear transfer.conn at any time, and bt_gatt_get_mtu()
     * must never see NULL. Taken under irq_lock as send_chunk() does. */
    struct bt_conn *mtu_conn;
    unsigned int key = irq_lock();
    mtu_conn = transfer.conn;
    if (mtu_conn) {
        bt_conn_ref(mtu_conn);
    }
    irq_unlock(key);

    if (!transfer.active || !mtu_conn) {
        goto done;
    }

    /* Mount SD once for the entire transfer batch */
    if (storage_mount()) {
        LOG_ERR("Transfer: SD mount failed");
        goto done;
    }
    mounted = true;

    /* A card swapped while this link is up: the index is the old card's,
     * so send nothing. The write which started this transfer has already
     * succeeded; the next download request or config save gets ATT 0x81
     * until main reloads after the disconnect. */
    if (storage_check_card_identity() == -ESTALE) {
        LOG_WRN("Transfer refused: card swapped, reload pending");
        goto done;
    }

    if (transfer.v2) {
        /* Any listed file: the current one through the main index, any
         * other scanned once (keep-alives meanwhile). Clamp the range to
         * the count; nothing in range ends with the end marker. */
        uint32_t count;

        last_keepalive = k_uptime_get();
        int ret = storage_file_prepare(transfer.index, &transfer.active,
                                       scan_progress, &count);
        if (ret) {
            LOG_WRN("Transfer: file %u not ready (%d)", transfer.index, ret);
            goto done;
        }
        if (transfer.end_cycle > count) {
            transfer.end_cycle = count;
        }
    }

    LOG_INF("Transfer start: file %d, cycles %u-%u, MTU=%d",
            transfer.v2 ? transfer.index : -1,
            (unsigned)transfer.start_cycle, (unsigned)transfer.end_cycle,
            bt_gatt_get_mtu(mtu_conn));
    const uint16_t hdr_size = transfer.v2 ? CHUNK_HEADER_SIZE_V2
                                          : CHUNK_HEADER_SIZE;

    while (transfer.current_cycle <= transfer.end_cycle) {
        /* Load cycle if starting fresh or moving to next */
        if (transfer.chunk_offset == 0) {
            uint16_t len;
            int ret = transfer.v2
                ? storage_file_read_cycle(transfer.index,
                                          transfer.current_cycle,
                                          transfer.cycle_buf,
                                          sizeof(transfer.cycle_buf), &len)
                : storage_read_cycle(transfer.current_cycle,
                                     transfer.cycle_buf,
                                     sizeof(transfer.cycle_buf), &len);
            if (ret || len == 0) {
                LOG_ERR("Failed to read cycle %u: %d",
                        (unsigned)transfer.current_cycle, ret);
                goto done;
            }
            transfer.cycle_len = len;
        }

        /* Send chunks for current cycle */
        while (transfer.chunk_offset < transfer.cycle_len) {
            uint16_t remaining = transfer.cycle_len - transfer.chunk_offset;
            bool is_first = (transfer.chunk_offset == 0);

            /* Read the MTU ONCE per chunk; both the chunk length and the
             * is_last flag are derived from this single value so they can't
             * disagree if the MTU changes mid-transfer. */
            uint16_t mtu = bt_gatt_get_mtu(mtu_conn);
            if (mtu <= 3 + hdr_size) {
                LOG_ERR("MTU too small for chunks: %d", mtu);
                goto done;
            }
            uint16_t max_data = (mtu - 3) - hdr_size;
            uint16_t chunk_len = remaining < max_data ? remaining : max_data;
            bool is_last = (remaining <= max_data);
            bool more_cycles = !is_last ||
                               (transfer.current_cycle < transfer.end_cycle);

            uint8_t flags = 0;
            if (is_first) flags |= CHUNK_FLAG_FIRST;
            if (is_last)  flags |= CHUNK_FLAG_LAST;
            if (more_cycles) flags |= CHUNK_FLAG_MORE_CYCLES;

            int sent = send_chunk(transfer.current_cycle, flags,
                                  transfer.cycle_buf,
                                  transfer.chunk_offset,
                                  chunk_len);
            if (sent < 0) {
                /* Connection lost or error — stop transfer */
                LOG_ERR("Transfer aborted at cycle %u offset %d",
                        (unsigned)transfer.current_cycle, transfer.chunk_offset);
                goto done;
            }

            transfer.chunk_offset += (uint16_t)sent;
            if (!more_cycles) {
                finished = true;
            }

            /* Keep the idle-timeout clock alive during long downloads */
            main_post_event(EVENT_BLE_ACTIVITY);

            /* Brief yield to let BLE stack process the notify */
            k_sleep(K_MSEC(10));

            /* Check if connection is still alive */
            if (!transfer.conn) {
                goto done;
            }
        }

        /* Move to next cycle */
        transfer.current_cycle++;
        transfer.chunk_offset = 0;
    }

    /* All cycles sent */
    LOG_INF("Transfer complete: cycles %u to %u",
            (unsigned)transfer.start_cycle, (unsigned)transfer.end_cycle);

done:
    /* A v2 transfer which did not end on a record's last chunk with bit 2
     * clear (nothing in range, a count of 0, a read or scan error) says so,
     * unless the link is gone (send_chunk() then sends nothing). */
    if (transfer.v2 && !finished) {
        send_header_only(0);
    }
    if (mtu_conn) {
        bt_conn_unref(mtu_conn);
    }
    if (mounted) {
        storage_unmount();
    }
    transfer.active = false;
    /* Drop the transfer's own conn ref exactly once, on whichever path
     * ends the transfer (completion or any early exit). Safe if abort
     * already released it — transfer_release_conn is a no-op then. */
    transfer_release_conn();
}

K_WORK_DEFINE(transfer_work, transfer_work_handler);

static int transfer_start(struct bt_conn *conn,
                          const struct bt_gatt_attr *cycle_data_attr,
                          bool v2, uint8_t index,
                          uint32_t start_cycle, uint32_t end_cycle)
{
    /* An abort clears transfer.active while the work item may still be
     * running its loop; starting now would reset the counters under it and
     * send the old cycle_buf under the new cycle number. Refuse until it
     * has finished (the app retries on ATT 0xFE). */
    if (transfer.active || k_work_busy_get(&transfer_work) != 0) {
        return -EBUSY;
    }

    transfer.active = true;
    transfer.v2 = v2;
    transfer.index = index;
    transfer.start_cycle = start_cycle;
    transfer.end_cycle = end_cycle;
    transfer.current_cycle = start_cycle;
    transfer.chunk_offset = 0;
    /* Hold our own reference on the connection for the life of the transfer
     * so the pointer can't dangle if the peer disconnects mid-transfer. This
     * is independent of the service's current_conn ref; it is released once
     * in transfer_release_conn() (completion or abort). */
    transfer.conn = bt_conn_ref(conn);
    transfer.attr = cycle_data_attr;

    /* Start transfer on dedicated workqueue (not system wq — see comment
     * at transfer_wq definition for why). */
    if (!transfer_wq_started) {
        k_work_queue_init(&transfer_wq);
        k_work_queue_start(&transfer_wq, transfer_stack,
                           K_THREAD_STACK_SIZEOF(transfer_stack),
                           TRANSFER_PRIORITY, NULL);
        transfer_wq_started = true;
    }
    k_work_submit_to_queue(&transfer_wq, &transfer_work);

    return 0;
}

int ble_transfer_start(struct bt_conn *conn,
                       const struct bt_gatt_attr *cycle_data_attr,
                       uint16_t start_cycle, uint16_t end_cycle)
{
    return transfer_start(conn, cycle_data_attr, false, 0,
                          start_cycle, end_cycle);
}

int ble_transfer_start_file(struct bt_conn *conn,
                            const struct bt_gatt_attr *cycle_data_attr,
                            uint8_t index, uint32_t first, uint32_t last)
{
    return transfer_start(conn, cycle_data_attr, true, index, first, last);
}

bool ble_transfer_busy(void)
{
    return transfer.active || k_work_busy_get(&transfer_work) != 0;
}

void ble_transfer_abort(void)
{
    transfer.active = false;
    /* Release the transfer's own conn ref (no-op if the work handler
     * already released it on completion). */
    transfer_release_conn();
}

