import {
  Sample,
  SAMPLE_FLAG_CO2_ERROR,
  SAMPLE_FLAG_ENV_ERROR,
  SAMPLE_FLAG_RANGE_ERROR,
  SAMPLE_FLAG_BLE_GAP,
  SAMPLE_FLAG_LID_UNEXPECTED,
  SAMPLE_FLAG_RESET_GAP,
} from '../models/types';

const CO2_INVALID_MASK =
  SAMPLE_FLAG_CO2_ERROR | SAMPLE_FLAG_RANGE_ERROR | SAMPLE_FLAG_BLE_GAP |
  SAMPLE_FLAG_LID_UNEXPECTED | SAMPLE_FLAG_RESET_GAP;

const ENV_INVALID_MASK =
  SAMPLE_FLAG_ENV_ERROR | SAMPLE_FLAG_BLE_GAP | SAMPLE_FLAG_RESET_GAP;

// A timestamp of 0 is the zero-filled hole a missed chunk leaves in a
// CRC-invalid cycle (flags 0 too, so the masks alone would pass it).
export function co2TrustFilter(s: Sample): boolean {
  return s.timestamp !== 0 && (s.flags & CO2_INVALID_MASK) === 0;
}

export function envTrustFilter(s: Sample): boolean {
  return s.timestamp !== 0 && (s.flags & ENV_INVALID_MASK) === 0;
}

export interface SampleCounts {
  total: number;
  co2Trusted: number;
  envTrusted: number;
  gapCount: number;
}

export function countSamples(samples: Sample[]): SampleCounts {
  let co2Trusted = 0;
  let envTrusted = 0;
  let gapCount = 0;
  for (const s of samples) {
    if (co2TrustFilter(s)) co2Trusted++;
    if (envTrustFilter(s)) envTrusted++;
    if (s.isBleGap || (s.flags & SAMPLE_FLAG_RESET_GAP) !== 0) gapCount++;
  }
  return {total: samples.length, co2Trusted, envTrusted, gapCount};
}
