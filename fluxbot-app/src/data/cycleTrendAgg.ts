import {Sample, TrendBin, TrendMeasurement} from '../models/types';
import {co2TrustFilter, envTrustFilter} from './sampleFilters';

const FIELD_BY_MEASUREMENT: Record<TrendMeasurement, keyof Sample> = {
  co2: 'co2Ppm',
  temp: 'tempC',
  humidity: 'humidityPct',
  pressure: 'pressureHpa',
};

export function computePhaseBreak(samples: Sample[]): number | null {
  for (const s of samples) {
    if (s.phase === 'burst') return s.timestamp;
  }
  return null;
}

export interface AlignedPoint {
  tSec: number;
  value: number;
}

export function alignToPhaseBreak(
  samples: Sample[],
  phaseBreakTimestamp: number,
  measurement: TrendMeasurement,
): AlignedPoint[] {
  const field = FIELD_BY_MEASUREMENT[measurement];
  // CO2 values and env values fail under different flag sets — a
  // lid-unexpected sample has real env readings but untrusted CO2.
  const trusted = measurement === 'co2' ? co2TrustFilter : envTrustFilter;
  const out: AlignedPoint[] = [];
  for (const s of samples) {
    if (!trusted(s)) continue;
    const value = s[field];
    if (typeof value !== 'number' || Number.isNaN(value)) continue;
    out.push({tSec: s.timestamp - phaseBreakTimestamp, value});
  }
  return out;
}

// Median of a sorted array.
function median(sorted: number[]): number {
  const n = sorted.length;
  if (n === 0) return NaN;
  const mid = Math.floor(n / 2);
  return n % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

// Lower half median = q25; upper half median = q75.
// For odd-length input the middle sample is excluded from both halves.
function quartiles(values: number[]): {q25: number; median: number; q75: number} {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  if (n === 0) return {q25: NaN, median: NaN, q75: NaN};
  if (n === 1) return {q25: sorted[0], median: sorted[0], q75: sorted[0]};
  const mid = Math.floor(n / 2);
  const lower = sorted.slice(0, mid);
  const upper = n % 2 === 0 ? sorted.slice(mid) : sorted.slice(mid + 1);
  return {q25: median(lower), median: median(sorted), q75: median(upper)};
}

// Round x to the nearest multiple of binSec (toward zero on ties).
function nearestBin(x: number, binSec: number): number {
  return Math.round(x / binSec) * binSec;
}

export function binAndAggregate(
  alignedPerCycle: AlignedPoint[][],
  binSec: number,
): TrendBin[] {
  const buckets = new Map<number, number[]>();
  for (const cycleAligned of alignedPerCycle) {
    for (const p of cycleAligned) {
      const t = nearestBin(p.tSec, binSec);
      const arr = buckets.get(t);
      if (arr) arr.push(p.value);
      else buckets.set(t, [p.value]);
    }
  }
  const bins: TrendBin[] = [];
  for (const [tSec, values] of buckets) {
    const {q25, median: m, q75} = quartiles(values);
    bins.push({tSec, median: m, q25, q75, count: values.length});
  }
  bins.sort((a, b) => a.tSec - b.tSec);
  return bins;
}
