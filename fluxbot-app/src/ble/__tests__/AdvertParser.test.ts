import {parseManufacturerData} from '../AdvertParser';
import {DeviceMode} from '../../models/types';

// 12-byte manufacturer data:
// Vendor 0xFFFF, version 0x01, hash 0x1234, fw 0x0A (v0.10),
// battery 0x80, status 0x00, cycles 0x0100 (256), mode 0x00, reserved 0x00
const MOCK_MFR_DATA = new Uint8Array([
  0xff, 0xff, 0x01, 0x34, 0x12, 0x0a, 0x80, 0x00, 0x00, 0x01, 0x00, 0x00,
]);

// Same as MOCK_MFR_DATA but with byte 10 (mode) set to 0x05: config never
// loaded from SD, device is running on RAM defaults.
const MOCK_MFR_DATA_DEFAULTS_MODE = new Uint8Array([
  0xff, 0xff, 0x01, 0x34, 0x12, 0x0a, 0x80, 0x00, 0x00, 0x01, 0x05, 0x00,
]);

describe('parseManufacturerData', () => {
  it('parses valid 12-byte manufacturer data', () => {
    const result = parseManufacturerData(MOCK_MFR_DATA);
    expect(result).not.toBeNull();
    expect(result!.advertVersion).toBe(1);
    expect(result!.deviceIdHash).toBe(0x1234);
    expect(result!.firmwareVersion).toBe('0.10');
    expect(result!.cycleCount).toBe(256);
    expect(result!.mode).toBe(0x00);
    expect(result!.alarmFlags).toBe(0);
  });

  it('parses the alarm flags in byte 11', () => {
    const data = MOCK_MFR_DATA.slice();
    data[11] = 0x05;  // SD fault + cycles dropped
    expect(parseManufacturerData(data)!.alarmFlags).toBe(0x05);
  });

  it('parses the alarm flags in the stripped 10-byte form', () => {
    const stripped = new Uint8Array([
      0x01, 0x34, 0x12, 0x0a, 0x80, 0x00, 0x00, 0x01, 0x03, 0x02,
    ]);
    const result = parseManufacturerData(stripped)!;
    expect(result.mode).toBe(DeviceMode.LowPower);
    expect(result.alarmFlags).toBe(0x02);
  });

  it('parses mode 0x05 (config never loaded, running on defaults)', () => {
    const result = parseManufacturerData(MOCK_MFR_DATA_DEFAULTS_MODE);
    expect(result).not.toBeNull();
    expect(result!.mode).toBe(DeviceMode.Defaults);
  });

  it('decodes battery voltage correctly', () => {
    const result = parseManufacturerData(MOCK_MFR_DATA);
    expect(result!.batteryVoltage).toBeCloseTo(10510, -1);
  });

  it('returns null for short data', () => {
    expect(parseManufacturerData(new Uint8Array([0xff]))).toBeNull();
  });

  it('parses 10-byte data without vendor prefix (ble-manager format)', () => {
    // Same data as MOCK_MFR_DATA but without 0xFF 0xFF prefix
    const stripped = new Uint8Array([
      0x01, 0x34, 0x12, 0x0a, 0x80, 0x00, 0x00, 0x01, 0x00, 0x00,
    ]);
    const result = parseManufacturerData(stripped);
    expect(result).not.toBeNull();
    expect(result!.advertVersion).toBe(1);
    expect(result!.deviceIdHash).toBe(0x1234);
    expect(result!.firmwareVersion).toBe('0.10');
    expect(result!.cycleCount).toBe(256);
  });

  it('reads format 1 at v0.19 as 0.19, not the packed nibbles 1.3', () => {
    const data = MOCK_MFR_DATA.slice();
    data[5] = 0x13;  // (0 << 4) | 19, as format-1 firmware 0.19 sends it
    expect(parseManufacturerData(data)!.firmwareVersion).toBe('0.19');
  });

  it('reads the full version from format 2 (15 bytes with the vendor prefix)', () => {
    const data = new Uint8Array([
      0xff, 0xff, 0x02, 0x34, 0x12, 0x14, 0x80, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x14, 0x03,
    ]);
    const result = parseManufacturerData(data)!;
    expect(result.advertVersion).toBe(2);
    expect(result.firmwareVersion).toBe('0.20.3');
    expect(result.cycleCount).toBe(256);
    expect(result.alarmFlags).toBe(0x01);
  });

  it('reads the full version from format 2 with the prefix stripped (13 bytes)', () => {
    const stripped = new Uint8Array([
      0x02, 0x34, 0x12, 0x14, 0x80, 0x00, 0x00, 0x01, 0x05, 0x00, 0x01, 0x02, 0x00,
    ]);
    const result = parseManufacturerData(stripped)!;
    expect(result.firmwareVersion).toBe('1.2.0');
    expect(result.mode).toBe(DeviceMode.Defaults);
  });

  it('falls back to the packed byte when a format 2 payload is cut short', () => {
    const data = MOCK_MFR_DATA.slice();
    data[2] = 0x02;
    expect(parseManufacturerData(data)!.firmwareVersion).toBe('0.10');
  });
});
