import {co2TrustFilter, envTrustFilter, countSamples} from '../sampleFilters';
import {
  Sample,
  SAMPLE_FLAG_CO2_ERROR,
  SAMPLE_FLAG_ENV_ERROR,
  SAMPLE_FLAG_RANGE_ERROR,
  SAMPLE_FLAG_BLE_GAP,
  SAMPLE_FLAG_LID_UNEXPECTED,
  SAMPLE_FLAG_RESET_GAP,
} from '../../models/types';

const sample = (flags: number): Sample => ({
  timestamp: 1000,
  co2Ppm: 420,
  tempC: 22.5,
  humidityPct: 65,
  pressureHpa: 1013,
  flags,
  isValid: flags === 0,
  isBleGap: (flags & SAMPLE_FLAG_BLE_GAP) !== 0,
});

describe('co2TrustFilter', () => {
  it('keeps clean samples', () => {
    expect(co2TrustFilter(sample(0))).toBe(true);
  });

  it('keeps ENV_ERROR-only samples (CO2 still valid)', () => {
    expect(co2TrustFilter(sample(SAMPLE_FLAG_ENV_ERROR))).toBe(true);
  });

  it('drops CO2_ERROR samples', () => {
    expect(co2TrustFilter(sample(SAMPLE_FLAG_CO2_ERROR))).toBe(false);
  });

  it('drops RANGE_ERROR samples (CO2 out of range)', () => {
    expect(co2TrustFilter(sample(SAMPLE_FLAG_RANGE_ERROR))).toBe(false);
  });

  it('drops BLE_GAP samples', () => {
    expect(co2TrustFilter(sample(SAMPLE_FLAG_BLE_GAP))).toBe(false);
  });

  it('drops samples with combined CO2_ERROR and ENV_ERROR', () => {
    expect(co2TrustFilter(sample(SAMPLE_FLAG_CO2_ERROR | SAMPLE_FLAG_ENV_ERROR))).toBe(false);
  });
});

describe('envTrustFilter', () => {
  it('keeps clean samples', () => {
    expect(envTrustFilter(sample(0))).toBe(true);
  });

  it('keeps CO2_ERROR-only samples (env still valid)', () => {
    expect(envTrustFilter(sample(SAMPLE_FLAG_CO2_ERROR))).toBe(true);
  });

  it('keeps RANGE_ERROR-only samples (env still valid)', () => {
    expect(envTrustFilter(sample(SAMPLE_FLAG_RANGE_ERROR))).toBe(true);
  });

  it('drops ENV_ERROR samples', () => {
    expect(envTrustFilter(sample(SAMPLE_FLAG_ENV_ERROR))).toBe(false);
  });

  it('drops BLE_GAP samples', () => {
    expect(envTrustFilter(sample(SAMPLE_FLAG_BLE_GAP))).toBe(false);
  });
});

describe('countSamples', () => {
  it('counts trusted sets and gaps independently', () => {
    const samples = [
      sample(0),                          // both trusted
      sample(SAMPLE_FLAG_ENV_ERROR),      // co2 only
      sample(SAMPLE_FLAG_CO2_ERROR),      // env only
      sample(SAMPLE_FLAG_BLE_GAP),        // gap (neither)
      sample(SAMPLE_FLAG_RANGE_ERROR),    // env only (CO2 garbage)
    ];
    expect(countSamples(samples)).toEqual({
      total: 5,
      co2Trusted: 2,
      envTrusted: 3,
      gapCount: 1,
    });
  });

  it('handles empty input', () => {
    expect(countSamples([])).toEqual({
      total: 0,
      co2Trusted: 0,
      envTrusted: 0,
      gapCount: 0,
    });
  });
});

describe('lid-unexpected and reset-gap flags', () => {
  const base = {
    timestamp: 1786000000, co2Ppm: 450, tempC: 21, humidityPct: 50,
    pressureHpa: 1013, isValid: false, isBleGap: false,
  };

  it('reset-gap samples (0x20) fail both trust filters', () => {
    const s = {...base, flags: SAMPLE_FLAG_RESET_GAP};
    expect(co2TrustFilter(s)).toBe(false);
    expect(envTrustFilter(s)).toBe(false);
  });

  it('lid-unexpected samples (0x10) fail CO2 trust but keep env trust', () => {
    const s = {...base, flags: SAMPLE_FLAG_LID_UNEXPECTED};
    expect(co2TrustFilter(s)).toBe(false);
    expect(envTrustFilter(s)).toBe(true);
  });

  it('reset-gap samples count as gaps', () => {
    const s = {...base, flags: SAMPLE_FLAG_RESET_GAP};
    expect(countSamples([s]).gapCount).toBe(1);
  });
});

describe('zero-filled holes (timestamp 0)', () => {
  // A missed chunk in a CRC-invalid cycle leaves ts=0, co2=0, flags=0.
  const hole: Sample = {...sample(0), timestamp: 0, co2Ppm: 0};

  it('fails both trust filters although its flags are clear', () => {
    expect(co2TrustFilter(hole)).toBe(false);
    expect(envTrustFilter(hole)).toBe(false);
  });
});
