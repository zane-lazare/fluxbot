// Last calibration (0x002B): the device's latest CO2 calibration record.
// Layout (19 bytes, little-endian, firmware cal_log.h):
//   u8 version (1; 0 = no calibration recorded), u8 kind, u8 result, u8 flags,
//   u32 timestamp (RTC epoch s at the start), u16 co2_before ppm,
//   u16 co2_after ppm, u16 pressure hPa x 10, i16 temperature degC x 100,
//   u8 fw major, minor, patch.

export const CAL_RECORD_SIZE = 19;

/** kind: the 0x001C command byte which started it. */
export const CAL_KIND = {
  BACKGROUND: 0x01,
  FACTORY: 0x02,
} as const;

/** result: the 0x001C outcome. */
export const CAL_RESULT = {
  BACKGROUND_OK: 0x02,
  FAILED: 0x03,
  FACTORY_RESTORED: 0x04,
} as const;

export const CAL_FLAGS = {
  BEFORE_VALID: 0x01,
  AFTER_VALID: 0x02,
  ENV_VALID: 0x04,
  RTC_VALID: 0x08,
} as const;

/** One calibration, decoded. Readings the device marked invalid are null. */
export interface CalibrationRecord {
  kind: number;
  result: number;
  flags: number;
  timestamp: number;       // device epoch seconds; trust only when rtcValid
  rtcValid: boolean;
  co2BeforePpm: number | null;
  co2AfterPpm: number | null;
  pressureHpa: number | null;
  temperatureC: number | null;
  firmwareVersion: string;
}

/**
 * What the app knows of a device's latest calibration: a record, 'none' when
 * the device has 0x002B but has recorded no calibration, or null when the
 * firmware predates 0x002B or the read failed.
 */
export type LastCalibration = CalibrationRecord | 'none' | null;

/** Decode a 0x002B read. 'none' for version 0, null on a short read. */
export function parseCalRecord(bytes: Uint8Array): CalibrationRecord | 'none' | null {
  if (bytes.length >= 1 && bytes[0] === 0) {
    return 'none';
  }
  // A later layout version may append fields; the first 19 bytes keep their meaning.
  if (bytes.length < CAL_RECORD_SIZE) {
    return null;
  }
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const flags = v.getUint8(3);
  const envValid = (flags & CAL_FLAGS.ENV_VALID) !== 0;
  return {
    kind: v.getUint8(1),
    result: v.getUint8(2),
    flags,
    timestamp: v.getUint32(4, true),
    rtcValid: (flags & CAL_FLAGS.RTC_VALID) !== 0,
    co2BeforePpm: flags & CAL_FLAGS.BEFORE_VALID ? v.getUint16(8, true) : null,
    co2AfterPpm: flags & CAL_FLAGS.AFTER_VALID ? v.getUint16(10, true) : null,
    pressureHpa: envValid ? v.getUint16(12, true) / 10 : null,
    temperatureC: envValid ? v.getInt16(14, true) / 100 : null,
    firmwareVersion: `${v.getUint8(16)}.${v.getUint8(17)}.${v.getUint8(18)}`,
  };
}

/** True when two reads describe the same calibration. */
export function sameCalibration(a: LastCalibration, b: LastCalibration): boolean {
  if (a === null || b === null || a === 'none' || b === 'none') {
    return a === b;
  }
  return a.timestamp === b.timestamp && a.kind === b.kind && a.result === b.result;
}

/** "fresh-air calibration", "fresh-air calibration failed", "factory calibration restored". */
export function calibrationOutcome(rec: CalibrationRecord): string {
  if (rec.result === CAL_RESULT.BACKGROUND_OK) return 'fresh-air calibration';
  if (rec.result === CAL_RESULT.FACTORY_RESTORED) return 'factory calibration restored';
  if (rec.result === CAL_RESULT.FAILED) {
    return rec.kind === CAL_KIND.FACTORY
      ? 'factory restore failed'
      : 'fresh-air calibration failed';
  }
  return `calibration result ${rec.result}`;
}

/** "29 Nov 2026 14:05", or "date unknown" when the device clock was not set. */
export function calibrationDate(rec: CalibrationRecord): string {
  if (!rec.rtcValid) {
    return 'date unknown';
  }
  const d = new Date(rec.timestamp * 1000);
  const date = d.toLocaleDateString('en-GB', {day: 'numeric', month: 'short', year: 'numeric'});
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${date} ${hh}:${mm}`;
}

/**
 * The "Last calibrated" line: "29 Nov 2026 14:05, fresh-air calibration",
 * "Never" (device has recorded none), or "Unknown" (old firmware or a failed read).
 */
export function lastCalibratedText(lc: LastCalibration): string {
  if (lc === 'none') return 'Never';
  if (lc === null || lc === undefined) return 'Unknown';
  return `${calibrationDate(lc)}, ${calibrationOutcome(lc)}`;
}

/**
 * One line for the CSV metadata: ISO time (or the raw device epoch when the
 * clock was not set), outcome, CO2 either side, pressure, temperature, firmware.
 */
export function calibrationCsvText(rec: CalibrationRecord): string {
  const when = rec.rtcValid
    ? new Date(rec.timestamp * 1000).toISOString()
    : `clock not set (device time ${rec.timestamp})`;
  const parts = [
    when,
    calibrationOutcome(rec),
    `CO2 before ${rec.co2BeforePpm === null ? 'n/a' : `${rec.co2BeforePpm} ppm`}`,
    `after ${rec.co2AfterPpm === null ? 'n/a' : `${rec.co2AfterPpm} ppm`}`,
    `pressure ${rec.pressureHpa === null ? 'n/a' : `${rec.pressureHpa.toFixed(1)} hPa`}`,
    `temperature ${rec.temperatureC === null ? 'n/a' : `${rec.temperatureC.toFixed(2)} °C`}`,
    `firmware ${rec.firmwareVersion}`,
  ];
  return parts.join(', ');
}
