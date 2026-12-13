#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Fluxbot BLE test tool.

Legacy: predates the v4 cycle header. The cycle parsing here assumes the
earlier 10-byte header; current firmware writes a 13-byte v4 header (see
firmware/include/cycle.h).

Commands:
    status       — Read device info, battery, cycle count, config
    test-cycle   — Trigger test cycle, stream live samples, download + verify
    download     — Download new cycles since last_collected, verify CRC
    sync-time    — Set RTC to current system time
    live-reading — Single on-demand sensor read

Usage:
    python fluxbot_test.py [--name FLUX-001] [--address XX:XX:XX:XX:XX:XX] <command>
"""

import argparse
import asyncio
import binascii
import struct
import sys
import time
from datetime import datetime

from bleak import BleakClient, BleakScanner

# Fluxbot BLE UUIDs (base: 464C5558-xxxx-1000-8000-00805F9B34FB)
UUID_BASE = "464c5558-{:04x}-1000-8000-00805f9b34fb"

UUID_DEVICE_ID       = UUID_BASE.format(0x0002)
UUID_SITE_ID         = UUID_BASE.format(0x0003)
UUID_BATTERY         = UUID_BASE.format(0x0004)
UUID_CYCLE_COUNT     = UUID_BASE.format(0x0005)
UUID_LAST_COLLECTED  = UUID_BASE.format(0x0006)
UUID_CYCLE_DATA      = UUID_BASE.format(0x0007)
UUID_CYCLE_REQUEST   = UUID_BASE.format(0x0008)
UUID_LIVE_READING    = UUID_BASE.format(0x0009)
UUID_TIME_SYNC       = UUID_BASE.format(0x000A)
UUID_STATUS          = UUID_BASE.format(0x000B)
UUID_WAKE_INTERVAL   = UUID_BASE.format(0x0012)
UUID_CYCLE_OFFSET    = UUID_BASE.format(0x0013)
UUID_BASELINE_DUR    = UUID_BASE.format(0x0014)
UUID_BASELINE_INT    = UUID_BASE.format(0x0015)
UUID_BURST_DUR       = UUID_BASE.format(0x0016)
UUID_BURST_INT       = UUID_BASE.format(0x0017)
UUID_TEST_CYCLE      = UUID_BASE.format(0x0018)
UUID_LIVE_SAMPLE     = UUID_BASE.format(0x0019)
UUID_CHAMBER_VOL     = UUID_BASE.format(0x001A)
UUID_CHAMBER_AREA    = UUID_BASE.format(0x001B)
UUID_CO2_CALIBRATE   = UUID_BASE.format(0x001C)
UUID_LAST_STATUS     = UUID_BASE.format(0x001D)
UUID_DEVICE_TIME     = UUID_BASE.format(0x001E)

# Service UUID for scanning
UUID_SERVICE = UUID_BASE.format(0x0001)

# Chunk flags
CHUNK_FLAG_FIRST = 0x01
CHUNK_FLAG_LAST  = 0x02
CHUNK_FLAG_MORE  = 0x04

SAMPLE_SIZE = 13
CYCLE_HEADER_SIZE = 10


def parse_sample(data, offset=0):
    """Parse a 13-byte sample record."""
    ts, co2, temp, hum, pres, flags = struct.unpack_from("<IHhHHB", data, offset)
    return {
        "timestamp": ts,
        "co2_ppm": co2,
        "temp_c": temp / 100.0,
        "humidity": hum / 100.0,
        "pressure_hpa": pres / 10.0,
        "flags": flags,
    }


def parse_live_sample(data):
    """Parse a 16-byte live sample notification."""
    sample = parse_sample(data, 0)
    phase, idx, total = struct.unpack_from("BBB", data, 13)
    sample["phase"] = "BASELINE" if phase == 1 else "BURST"
    sample["index"] = idx
    sample["total"] = total
    return sample


def verify_cycle_crc(data):
    """Verify CRC32 of a cycle record."""
    if len(data) < CYCLE_HEADER_SIZE + 4:
        return False
    payload = data[:-4]
    stored_crc = struct.unpack_from("<I", data, len(data) - 4)[0]
    computed_crc = binascii.crc32(payload) & 0xFFFFFFFF
    return stored_crc == computed_crc


def parse_cycle(data):
    """Parse a complete cycle record."""
    ts, bl_count, bu_count, status, ext_flags = struct.unpack_from(
        "<IHHBB", data, 0
    )
    return {
        "timestamp": ts,
        "baseline_count": bl_count,
        "burst_count": bu_count,
        "status_flags": status,
        "ext_flags": ext_flags,
        "is_test": bool(ext_flags & 0x01),
        "crc_valid": verify_cycle_crc(data),
    }


async def find_device(name_filter=None):
    """Scan for a Fluxbot device."""
    print("Scanning for Fluxbot devices...")
    devices = await BleakScanner.discover(timeout=10.0)
    for d in devices:
        if name_filter and name_filter in (d.name or ""):
            print(f"Found: {d.name} ({d.address})")
            return d
        if d.name and d.name.startswith("FLUX"):
            print(f"Found: {d.name} ({d.address})")
            return d
    return None


async def read_u16(client, uuid):
    data = await client.read_gatt_char(uuid)
    return struct.unpack("<H", data)[0] if len(data) >= 2 else 0


async def read_u32(client, uuid):
    data = await client.read_gatt_char(uuid)
    return struct.unpack("<I", data)[0] if len(data) >= 4 else 0


async def read_str(client, uuid):
    data = await client.read_gatt_char(uuid)
    return data.decode("utf-8", errors="replace").rstrip("\x00")


async def cmd_status(client):
    """Read and print device status."""
    device_id = await read_str(client, UUID_DEVICE_ID)
    site_id = await read_str(client, UUID_SITE_ID)
    battery = await read_u16(client, UUID_BATTERY)
    cycles = await read_u32(client, UUID_CYCLE_COUNT)
    collected = await read_u32(client, UUID_LAST_COLLECTED)
    status = (await client.read_gatt_char(UUID_STATUS))[0]
    wake_int = await read_u16(client, UUID_WAKE_INTERVAL)
    offset = await read_u16(client, UUID_CYCLE_OFFSET)
    bl_dur = await read_u16(client, UUID_BASELINE_DUR)
    bl_int = await read_u16(client, UUID_BASELINE_INT)
    bu_dur = await read_u16(client, UUID_BURST_DUR)
    bu_int = await read_u16(client, UUID_BURST_INT)

    pending = cycles - collected
    bl_samples = bl_dur * 60 // bl_int if bl_int > 0 else 0
    bu_samples = bu_dur * 60 // bu_int if bu_int > 0 else 0

    # Chamber geometry, device time and last-cycle flags (absent on older firmware)
    try:
        chamber_vol = await read_u16(client, UUID_CHAMBER_VOL)
        chamber_area = await read_u16(client, UUID_CHAMBER_AREA)
        device_time = await read_u32(client, UUID_DEVICE_TIME)
        last_status = (await client.read_gatt_char(UUID_LAST_STATUS))[0]
        has_ext = True
    except Exception:
        chamber_vol = chamber_area = device_time = last_status = 0
        has_ext = False

    print(f"\nDevice:     {device_id}")
    print(f"Site:       {site_id}")
    print(f"Battery:    {battery} mV")
    print(f"Cycles:     {cycles}")
    print(f"Collected:  {collected} ({pending} pending)")
    status_labels = {0x00: "OK", 0x02: "Error", 0x03: "Low power"}
    print(f"Status:     0x{status:02X} ({status_labels.get(status, 'Unknown')})")
    print(f"Schedule:   {wake_int} min interval, {offset} min offset")
    print(f"Baseline:   {bl_dur} min @ {bl_int}s intervals ({bl_samples} samples)")
    print(f"Burst:      {bu_dur} min @ {bu_int}s intervals ({bu_samples} samples)")
    if has_ext:
        print(f"Chamber:    {chamber_vol} mL / {chamber_area} cm²")
        print(f"Dev Time:   {device_time}")
        print(f"Last Flags: 0x{last_status:02X}")
    else:
        print("(chamber, device-time and last-flags characteristics not available)")


async def cmd_test_cycle(client):
    """Trigger test cycle, stream live samples, then download and verify."""
    cycle_complete = asyncio.Event()
    samples_received = []

    def on_live_sample(sender, data):
        sample = parse_live_sample(data)
        samples_received.append(sample)
        print(
            f"  [{sample['phase']:>8s} {sample['index']+1}/{sample['total']}] "
            f"CO2: {sample['co2_ppm']} ppm  "
            f"Temp: {sample['temp_c']:.2f}\u00b0C  "
            f"Hum: {sample['humidity']:.1f}%  "
            f"Press: {sample['pressure_hpa']:.1f} hPa"
        )
        if sample["phase"] == "BURST" and sample["index"] + 1 == sample["total"]:
            cycle_complete.set()

    # Subscribe to live samples
    await client.start_notify(UUID_LIVE_SAMPLE, on_live_sample)
    print("Subscribed to live samples")

    # Get cycle count before
    count_before = await read_u32(client, UUID_CYCLE_COUNT)

    # Trigger test cycle
    await client.write_gatt_char(UUID_TEST_CYCLE, b"\x01")
    print("Test cycle triggered \u2014 streaming samples:\n")

    # Wait for completion (timeout 5 min)
    try:
        await asyncio.wait_for(cycle_complete.wait(), timeout=300)
    except asyncio.TimeoutError:
        print("\nERROR: Test cycle timed out")
        await client.stop_notify(UUID_LIVE_SAMPLE)
        return

    await client.stop_notify(UUID_LIVE_SAMPLE)
    print(f"\nReceived {len(samples_received)} live samples")

    # Wait briefly for cycle to save to SD
    await asyncio.sleep(2)

    # Download and verify the new cycle
    count_after = await read_u32(client, UUID_CYCLE_COUNT)
    if count_after <= count_before:
        print("WARNING: Cycle count did not increase after test cycle")
        return

    print(f"\nDownloading cycle {count_after}...")
    cycle_data = await download_cycle(client, count_after, count_after)
    if cycle_data:
        info = parse_cycle(cycle_data[0])
        print(f"  Baseline: {info['baseline_count']} samples")
        print(f"  Burst:    {info['burst_count']} samples")
        print(f"  Status:   0x{info['status_flags']:02X}")
        print(f"  Test:     {info['is_test']}")
        print(f"  CRC:      {'PASS' if info['crc_valid'] else 'FAIL'}")
        print(f"\nResult: {'PASS' if info['crc_valid'] else 'FAIL'}")


async def download_cycle(client, start, end):
    """Request and reassemble cycle data via chunked notifications."""
    chunks = {}
    transfer_done = asyncio.Event()

    def on_chunk(sender, data):
        if len(data) < 7:
            return
        flags = data[0]
        cycle_num = struct.unpack_from("<H", data, 1)[0]
        chunk_offset = struct.unpack_from("<H", data, 3)[0]
        chunk_len = struct.unpack_from("<H", data, 5)[0]
        chunk_data = data[7 : 7 + chunk_len]

        if cycle_num not in chunks:
            chunks[cycle_num] = bytearray()

        # Extend buffer if needed
        needed = chunk_offset + chunk_len
        if len(chunks[cycle_num]) < needed:
            chunks[cycle_num].extend(
                b"\x00" * (needed - len(chunks[cycle_num]))
            )
        chunks[cycle_num][chunk_offset : chunk_offset + chunk_len] = chunk_data

        if flags & CHUNK_FLAG_LAST:
            if not (flags & CHUNK_FLAG_MORE):
                transfer_done.set()

    await client.start_notify(UUID_CYCLE_DATA, on_chunk)

    # Send cycle request
    req = struct.pack("<HH", start, end)
    await client.write_gatt_char(UUID_CYCLE_REQUEST, req)

    try:
        await asyncio.wait_for(transfer_done.wait(), timeout=60)
    except asyncio.TimeoutError:
        print("WARNING: Transfer timed out")

    await client.stop_notify(UUID_CYCLE_DATA)
    return [bytes(chunks[n]) for n in sorted(chunks.keys())]


async def cmd_download(client):
    """Download all new cycles since last_collected."""
    cycles = await read_u32(client, UUID_CYCLE_COUNT)
    collected = await read_u32(client, UUID_LAST_COLLECTED)

    if collected >= cycles:
        print("Up to date \u2014 no new cycles")
        return

    pending = cycles - collected
    print(f"Downloading {pending} cycles ({collected + 1} to {cycles})...")

    cycle_data = await download_cycle(client, collected + 1, cycles)

    # Verify and report
    passed = 0
    failed = 0
    for i, data in enumerate(cycle_data):
        info = parse_cycle(data)
        status = "PASS" if info["crc_valid"] else "FAIL"
        if info["crc_valid"]:
            passed += 1
        else:
            failed += 1
        print(
            f"  Cycle {collected + 1 + i}: "
            f"{info['baseline_count']}bl + {info['burst_count']}bu  "
            f"CRC: {status}"
        )

    # Save to file
    ts = datetime.now().strftime("%Y%m%d_%H%M%S")
    filename = f"fluxbot_data_{ts}.bin"
    with open(filename, "wb") as f:
        for data in cycle_data:
            f.write(data)
    print(f"\nSaved to {filename}")
    print(f"Result: {passed} passed, {failed} failed")

    # Update last_collected
    if failed == 0:
        await client.write_gatt_char(
            UUID_LAST_COLLECTED, struct.pack("<I", cycles)
        )
        print(f"Updated last_collected to {cycles}")


async def cmd_sync_time(client):
    """Set RTC to current system time."""
    now = int(time.time())
    await client.write_gatt_char(UUID_TIME_SYNC, struct.pack("<I", now))
    print(f"RTC synced to {datetime.fromtimestamp(now)} (epoch: {now})")


async def cmd_live_reading(client):
    """Read live sensor data."""
    data = await client.read_gatt_char(UUID_LIVE_READING)

    if len(data) == 1:
        errors = {
            0x01: "Mid-cycle (busy)",
            0x03: "Rate limited",
        }
        print(f"Error: {errors.get(data[0], f'Unknown (0x{data[0]:02X})')}")
        return

    if len(data) >= 13:
        co2, temp, hum, pres, ts, flags = struct.unpack_from("<HhHHIB", data, 0)
        flag_labels = []
        if flags & 0x01:
            flag_labels.append("CO2_ERROR")
        if flags & 0x02:
            flag_labels.append("ENV_ERROR")
        flag_str = ", ".join(flag_labels) if flag_labels else "none"
        print(f"CO2:      {co2} ppm")
        print(f"Temp:     {temp / 100.0:.2f} \u00b0C")
        print(f"Humidity: {hum / 100.0:.1f} %")
        print(f"Pressure: {pres / 10.0:.1f} hPa")
        print(f"Time:     {datetime.fromtimestamp(ts)}")
        print(f"Flags:    0x{flags:02X} ({flag_str})")


async def cmd_calibrate(client):
    """Trigger CO2 background calibration."""
    print("WARNING: Ensure sensor is exposed to fresh outdoor air (~400 ppm).")
    print("Do not calibrate indoors.")
    confirm = input("Proceed? (y/N): ")
    if confirm.lower() != "y":
        print("Cancelled.")
        return

    try:
        await client.write_gatt_char(UUID_CO2_CALIBRATE, b"\x01")
        print("CO2 calibration triggered successfully.")
    except Exception as e:
        print(f"Calibration failed: {e}")


async def main():
    parser = argparse.ArgumentParser(description="Fluxbot BLE test tool")
    parser.add_argument(
        "command",
        choices=["status", "test-cycle", "download", "sync-time",
                 "live-reading", "calibrate"],
    )
    parser.add_argument(
        "--name", default=None, help="Device name filter (e.g., FLUX-001)"
    )
    parser.add_argument(
        "--address", default=None, help="Device MAC address (skip scan)"
    )
    args = parser.parse_args()

    # Find device
    if args.address:
        address = args.address
    else:
        device = await find_device(args.name)
        if not device:
            print("No Fluxbot device found")
            sys.exit(1)
        address = device.address

    # Connect
    print(f"Connecting to {address}...")
    async with BleakClient(address) as client:
        print(f"Connected (MTU: {client.mtu_size})")

        commands = {
            "status": cmd_status,
            "test-cycle": cmd_test_cycle,
            "download": cmd_download,
            "sync-time": cmd_sync_time,
            "live-reading": cmd_live_reading,
            "calibrate": cmd_calibrate,
        }
        await commands[args.command](client)


if __name__ == "__main__":
    asyncio.run(main())
