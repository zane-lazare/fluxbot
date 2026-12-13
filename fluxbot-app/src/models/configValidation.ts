// Limits mirror the firmware clamps in firmware/include/config.h.
// ID buffers are 16 bytes including the NUL, so 15 usable bytes.
export const ID_MAX_BYTES = 15;
export const MIN_BASELINE_INTERVAL_SEC = 30;
export const MAX_BASELINE_INTERVAL_SEC = 3600;
export const MIN_BURST_INTERVAL_SEC = 1;
export const MAX_BURST_INTERVAL_SEC = 600;
// servo_move_duration_ms: 0 = instant, otherwise [2000, 5000].
export const MIN_SERVO_MOVE_DURATION_MS = 2000;
export const MAX_SERVO_MOVE_DURATION_MS = 5000;
// Baseline and burst durations (CONFIG_MIN/MAX_DURATION_MIN).
export const MIN_DURATION_MIN = 1;
export const MAX_DURATION_MIN = 720;
// BLE idle timeout: 0 = never, otherwise [60, 3600] (CONFIG_MIN/MAX_IDLE_TIMEOUT_SEC).
export const MIN_IDLE_TIMEOUT_SEC = 60;
export const MAX_IDLE_TIMEOUT_SEC = 3600;

export interface ValidationResult {
  valid: boolean;
  error?: string;
}

// IDs are limited to printable ASCII so one character is one byte on the
// device, in the BLE name, and in exported CSV.
function validateId(value: string): ValidationResult {
  if (!value) return { valid: false, error: 'Required' };
  if (/\s/.test(value)) return { valid: false, error: 'No whitespace allowed' };
  if (!/^[\x21-\x7E]+$/.test(value)) {
    return { valid: false, error: 'Letters, digits and symbols only (ASCII)' };
  }
  if (value.length > ID_MAX_BYTES) {
    return { valid: false, error: `Max ${ID_MAX_BYTES} characters` };
  }
  return { valid: true };
}

export function validateDeviceId(value: string): ValidationResult {
  return validateId(value);
}

export function validateSiteId(value: string): ValidationResult {
  return validateId(value);
}

export function validatePasskey(value: string): ValidationResult {
  if (!/^\d{6}$/.test(value)) return { valid: false, error: 'Must be exactly 6 digits' };
  return { valid: true };
}

export function validateWakeInterval(minutes: number): ValidationResult {
  if (minutes <= 0) return { valid: false, error: 'Must be greater than 0' };
  if (1440 % minutes !== 0) return {
    valid: false, error: 'Must evenly divide 1440 (minutes in a day)',
  };
  return { valid: true };
}

export function validateCycleOffset(offset: number, wakeInterval: number): ValidationResult {
  if (offset >= wakeInterval) return {
    valid: false, error: `Must be less than wake interval (${wakeInterval})`,
  };
  return { valid: true };
}

export function validateBaselineInterval(seconds: number): ValidationResult {
  if (seconds < MIN_BASELINE_INTERVAL_SEC) {
    return { valid: false, error: `Minimum ${MIN_BASELINE_INTERVAL_SEC} seconds` };
  }
  if (seconds > MAX_BASELINE_INTERVAL_SEC) {
    return { valid: false, error: `Maximum ${MAX_BASELINE_INTERVAL_SEC} seconds` };
  }
  return { valid: true };
}

export function validateBurstInterval(seconds: number): ValidationResult {
  if (seconds < MIN_BURST_INTERVAL_SEC) return { valid: false, error: 'Minimum 1 second' };
  if (seconds > MAX_BURST_INTERVAL_SEC) {
    return { valid: false, error: `Maximum ${MAX_BURST_INTERVAL_SEC} seconds` };
  }
  return { valid: true };
}

// Strict whole-number parse: "", "12abc", "1.5" and "-3" are not numbers
// here, although parseInt would accept some of them.
function parseWhole(value: string): number | null {
  const v = value.trim();
  return /^\d+$/.test(v) ? parseInt(v, 10) : null;
}

/** A baseline or burst duration field, in whole minutes, 1–720. */
export function validateDuration(value: string): ValidationResult {
  if (value.trim() === '') return { valid: false, error: 'Required' };
  const n = parseWhole(value);
  if (n === null) return { valid: false, error: 'Whole minutes only' };
  if (n < MIN_DURATION_MIN) return { valid: false, error: `Minimum ${MIN_DURATION_MIN} minute` };
  if (n > MAX_DURATION_MIN) return { valid: false, error: `Maximum ${MAX_DURATION_MIN} minutes` };
  return { valid: true };
}

/** The BLE idle timeout field, in whole seconds: 0 (never) or 60–3600. */
export function validateIdleTimeout(value: string): ValidationResult {
  const range = `0 (never) or ${MIN_IDLE_TIMEOUT_SEC}–${MAX_IDLE_TIMEOUT_SEC} seconds`;
  if (value.trim() === '') return { valid: false, error: 'Required' };
  const n = parseWhole(value);
  if (n === null) return { valid: false, error: 'Whole seconds only' };
  if (n !== 0 && (n < MIN_IDLE_TIMEOUT_SEC || n > MAX_IDLE_TIMEOUT_SEC)) {
    return { valid: false, error: range };
  }
  return { valid: true };
}

export function validateDurations(
  baselineMin: number,
  burstMin: number,
  wakeIntervalMin: number,
): ValidationResult {
  const total = baselineMin + burstMin;
  if (total > wakeIntervalMin) return {
    valid: false,
    error: `Baseline (${baselineMin}) + Burst (${burstMin}) = ${total} min exceeds wake interval (${wakeIntervalMin})`,
  };
  return { valid: true };
}

export function deriveSampleCount(durationMin: number, intervalSec: number): number {
  if (durationMin === 0 || intervalSec === 0) return 0;
  return Math.floor((durationMin * 60) / intervalSec);
}

/**
 * Snap a servo move-duration slider value to one the firmware keeps as-is:
 * 0 (instant) or 2000–5000 ms in 100 ms steps. Values between 0 and 2000
 * go to whichever end is closer, since the firmware would raise them to 2000.
 */
export function snapServoMoveDuration(ms: number): number {
  const rounded = Math.round(ms / 100) * 100;
  if (rounded <= 0) return 0;
  if (rounded < MIN_SERVO_MOVE_DURATION_MS) {
    return rounded < MIN_SERVO_MOVE_DURATION_MS / 2 ? 0 : MIN_SERVO_MOVE_DURATION_MS;
  }
  return Math.min(rounded, MAX_SERVO_MOVE_DURATION_MS);
}
