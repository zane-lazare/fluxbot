import {
  BATTERY_WARNING_MV,
  BATTERY_CRITICAL_MV,
  BATTERY_HYSTERESIS_MV,
  batteryLevel,
} from '../batteryThresholds';

describe('batteryThresholds constants', () => {
  it('mirrors firmware values', () => {
    expect(BATTERY_WARNING_MV).toBe(10200);
    expect(BATTERY_CRITICAL_MV).toBe(9000);
    expect(BATTERY_HYSTERESIS_MV).toBe(100);
  });
});

describe('batteryLevel()', () => {
  it('returns unknown for zero or negative mV', () => {
    expect(batteryLevel(0)).toBe('unknown');
    expect(batteryLevel(-1)).toBe('unknown');
  });

  it('returns critical strictly below 9000 mV', () => {
    expect(batteryLevel(8999)).toBe('critical');
    expect(batteryLevel(8000)).toBe('critical');
  });

  it('returns warning at or below 10200 mV but at/above 9000', () => {
    expect(batteryLevel(9000)).toBe('warning');
    expect(batteryLevel(10199)).toBe('warning');
  });

  it('returns normal above 10200 mV', () => {
    expect(batteryLevel(10200)).toBe('normal');
    expect(batteryLevel(12600)).toBe('normal');
  });

  it('applies hysteresis when previous level was warning', () => {
    // Ceiling is WARNING + HYSTERESIS = 10300.
    // mv < 10300 stays warning; mv >= 10300 exits to normal.
    expect(batteryLevel(10250, 'warning')).toBe('warning');
    expect(batteryLevel(10300, 'warning')).toBe('normal'); // exact ceiling
    expect(batteryLevel(10301, 'warning')).toBe('normal');
  });

  it('applies hysteresis when previous level was critical', () => {
    // Critical ceiling is CRITICAL + HYSTERESIS = 9100.
    expect(batteryLevel(9050, 'critical')).toBe('critical');
    expect(batteryLevel(9100, 'critical')).toBe('warning'); // exact ceiling
    expect(batteryLevel(9101, 'critical')).toBe('warning');
  });

  it('does not apply hysteresis when previous level was normal', () => {
    expect(batteryLevel(10199, 'normal')).toBe('warning');
  });

  it('treats unknown previous as no hysteresis', () => {
    expect(batteryLevel(10250, 'unknown')).toBe('normal');
  });
});
