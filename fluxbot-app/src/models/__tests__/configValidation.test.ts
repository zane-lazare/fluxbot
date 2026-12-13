import {
  validateDeviceId,
  validateSiteId,
  validatePasskey,
  validateWakeInterval,
  validateCycleOffset,
  validateBaselineInterval,
  validateBurstInterval,
  validateDurations,
  deriveSampleCount,
  snapServoMoveDuration,
  validateDuration,
  validateIdleTimeout,
} from '../configValidation';

describe('validateDeviceId', () => {
  it('accepts valid device ID', () => {
    expect(validateDeviceId('FLUX-042')).toEqual({ valid: true });
  });
  it('rejects empty string', () => {
    expect(validateDeviceId('')).toEqual({ valid: false, error: 'Required' });
  });
  it('rejects whitespace', () => {
    expect(validateDeviceId('FLUX 042')).toEqual({
      valid: false, error: 'No whitespace allowed',
    });
  });
  it('accepts 15 chars (firmware limit)', () => {
    expect(validateDeviceId('A'.repeat(15))).toEqual({ valid: true });
  });
  it('rejects >15 chars', () => {
    expect(validateDeviceId('A'.repeat(16))).toEqual({
      valid: false, error: 'Max 15 characters',
    });
  });
  it('rejects non-ASCII characters', () => {
    expect(validateDeviceId('FLÜX').valid).toBe(false);
  });
});

describe('validateSiteId', () => {
  it('accepts valid site ID', () => {
    expect(validateSiteId('WETLAND-A')).toEqual({ valid: true });
  });
  it('rejects empty string', () => {
    expect(validateSiteId('')).toEqual({ valid: false, error: 'Required' });
  });
  it('rejects whitespace', () => {
    expect(validateSiteId('FLUX 042')).toEqual({
      valid: false, error: 'No whitespace allowed',
    });
  });
  it('rejects >15 chars', () => {
    expect(validateSiteId('A'.repeat(16))).toEqual({
      valid: false, error: 'Max 15 characters',
    });
  });
  it('rejects non-ASCII characters', () => {
    expect(validateSiteId('SITE-é').valid).toBe(false);
  });
});

describe('validatePasskey', () => {
  it('accepts 6 digits', () => {
    expect(validatePasskey('123456')).toEqual({ valid: true });
  });
  it('rejects non-numeric', () => {
    expect(validatePasskey('12345a')).toEqual({
      valid: false, error: 'Must be exactly 6 digits',
    });
  });
  it('rejects wrong length', () => {
    expect(validatePasskey('12345')).toEqual({
      valid: false, error: 'Must be exactly 6 digits',
    });
  });
});

describe('validateWakeInterval', () => {
  it('accepts value that divides 1440', () => {
    expect(validateWakeInterval(60)).toEqual({ valid: true });
  });
  it('rejects value that does not divide 1440', () => {
    expect(validateWakeInterval(7)).toEqual({
      valid: false, error: 'Must evenly divide 1440 (minutes in a day)',
    });
  });
  it('rejects zero', () => {
    expect(validateWakeInterval(0)).toEqual({
      valid: false, error: 'Must be greater than 0',
    });
  });
});

describe('validateCycleOffset', () => {
  it('accepts value less than wake interval', () => {
    expect(validateCycleOffset(10, 60)).toEqual({ valid: true });
  });
  it('rejects value >= wake interval', () => {
    expect(validateCycleOffset(60, 60)).toEqual({
      valid: false, error: 'Must be less than wake interval (60)',
    });
  });
});

describe('validateBaselineInterval', () => {
  it('accepts 30 and 3600 (firmware limits)', () => {
    expect(validateBaselineInterval(30)).toEqual({ valid: true });
    expect(validateBaselineInterval(3600)).toEqual({ valid: true });
  });
  it('rejects < 30', () => {
    expect(validateBaselineInterval(29)).toEqual({
      valid: false, error: 'Minimum 30 seconds',
    });
  });
  it('rejects > 3600', () => {
    expect(validateBaselineInterval(3601)).toEqual({
      valid: false, error: 'Maximum 3600 seconds',
    });
  });
});

describe('validateBurstInterval', () => {
  it('accepts >= 1', () => {
    expect(validateBurstInterval(1)).toEqual({ valid: true });
  });
  it('rejects < 1', () => {
    expect(validateBurstInterval(0)).toEqual({
      valid: false, error: 'Minimum 1 second',
    });
  });
  it('rejects > 600', () => {
    expect(validateBurstInterval(601)).toEqual({
      valid: false, error: 'Maximum 600 seconds',
    });
  });
});

describe('validateDurations', () => {
  it('accepts when baseline + burst <= wake interval', () => {
    expect(validateDurations(30, 20, 60)).toEqual({ valid: true });
  });
  it('rejects when baseline + burst > wake interval', () => {
    expect(validateDurations(40, 30, 60)).toEqual({
      valid: false,
      error: 'Baseline (40) + Burst (30) = 70 min exceeds wake interval (60)',
    });
  });
  it('accepts when exactly equal', () => {
    expect(validateDurations(30, 30, 60)).toEqual({ valid: true });
  });
});

describe('deriveSampleCount', () => {
  it('computes sample count from duration and interval', () => {
    expect(deriveSampleCount(50, 60)).toBe(50);  // 50 min * 60s / 60s
  });
  it('returns 0 for zero duration', () => {
    expect(deriveSampleCount(0, 60)).toBe(0);
  });
});

describe('snapServoMoveDuration', () => {
  it('keeps 0 and values in 2000-5000', () => {
    expect(snapServoMoveDuration(0)).toBe(0);
    expect(snapServoMoveDuration(2000)).toBe(2000);
    expect(snapServoMoveDuration(3450)).toBe(3500);
    expect(snapServoMoveDuration(5000)).toBe(5000);
  });
  it('never returns a value the firmware would raise (100-1900)', () => {
    for (let v = 0; v <= 5000; v += 50) {
      const out = snapServoMoveDuration(v);
      expect(out === 0 || (out >= 2000 && out <= 5000)).toBe(true);
    }
    expect(snapServoMoveDuration(900)).toBe(0);
    expect(snapServoMoveDuration(1000)).toBe(2000);
    expect(snapServoMoveDuration(1900)).toBe(2000);
  });
});

describe('validateDuration', () => {
  it('accepts whole minutes 1 to 720', () => {
    expect(validateDuration('1').valid).toBe(true);
    expect(validateDuration('720').valid).toBe(true);
    expect(validateDuration(' 50 ').valid).toBe(true);
  });

  it('rejects blank, zero, over 720 and anything not a whole number', () => {
    expect(validateDuration('')).toEqual({valid: false, error: 'Required'});
    expect(validateDuration('0')).toEqual({valid: false, error: 'Minimum 1 minute'});
    expect(validateDuration('721')).toEqual({valid: false, error: 'Maximum 720 minutes'});
    for (const v of ['12abc', '1.5', '-3', 'abc']) {
      expect(validateDuration(v)).toEqual({valid: false, error: 'Whole minutes only'});
    }
  });
});

describe('validateIdleTimeout', () => {
  it('accepts 0 (never) and 60 to 3600', () => {
    for (const v of ['0', '60', '300', '3600']) {
      expect(validateIdleTimeout(v).valid).toBe(true);
    }
  });

  it('rejects 1 to 59, over 3600, blank and non-numbers', () => {
    for (const v of ['1', '59', '3601']) {
      expect(validateIdleTimeout(v)).toEqual({valid: false, error: '0 (never) or 60–3600 seconds'});
    }
    expect(validateIdleTimeout('')).toEqual({valid: false, error: 'Required'});
    expect(validateIdleTimeout('5m')).toEqual({valid: false, error: 'Whole seconds only'});
  });
});
