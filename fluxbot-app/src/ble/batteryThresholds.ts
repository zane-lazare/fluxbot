// Mirror of firmware/include/power.h:33-34.
// BATTERY_HARD_CUTOFF_MV (line 35) is intentionally omitted — the BMS
// disconnects before the app would meaningfully render that state.
// Update both when changing thresholds; firmware is canonical.
export const BATTERY_WARNING_MV = 10200;
export const BATTERY_CRITICAL_MV = 9000;
export const BATTERY_HYSTERESIS_MV = 100;

export type BatteryLevel = 'normal' | 'warning' | 'critical' | 'unknown';

export function batteryLevel(mv: number, previous?: BatteryLevel): BatteryLevel {
  if (mv <= 0) return 'unknown';
  // Hysteresis: once warning/critical, requires +HYSTERESIS to drop back.
  // Prevents advert-jitter (~20 mV resolution) from oscillating color.
  const warningCeil =
    previous === 'warning' || previous === 'critical'
      ? BATTERY_WARNING_MV + BATTERY_HYSTERESIS_MV
      : BATTERY_WARNING_MV;
  const criticalCeil =
    previous === 'critical'
      ? BATTERY_CRITICAL_MV + BATTERY_HYSTERESIS_MV
      : BATTERY_CRITICAL_MV;
  if (mv < criticalCeil) return 'critical';
  if (mv < warningCeil) return 'warning';
  return 'normal';
}
