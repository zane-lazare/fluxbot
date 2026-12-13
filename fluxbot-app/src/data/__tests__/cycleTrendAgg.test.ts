import {
  computePhaseBreak,
  alignToPhaseBreak,
  binAndAggregate,
} from '../cycleTrendAgg';
import {Sample} from '../../models/types';

function s(overrides: Partial<Sample> & {timestamp: number; phase: 'baseline' | 'burst'}): Sample {
  return {
    co2Ppm: 400,
    tempC: 20,
    humidityPct: 50,
    pressureHpa: 1013,
    flags: 0,
    isValid: true,
    isBleGap: false,
    ...overrides,
  };
}

describe('computePhaseBreak', () => {
  it('returns the timestamp of the first burst sample', () => {
    const samples = [
      s({timestamp: 1000, phase: 'baseline'}),
      s({timestamp: 1010, phase: 'baseline'}),
      s({timestamp: 1100, phase: 'burst'}),
      s({timestamp: 1110, phase: 'burst'}),
    ];
    expect(computePhaseBreak(samples)).toBe(1100);
  });

  it('returns null when there is no burst phase', () => {
    const samples = [s({timestamp: 1000, phase: 'baseline'})];
    expect(computePhaseBreak(samples)).toBeNull();
  });

  it('returns null for empty input', () => {
    expect(computePhaseBreak([])).toBeNull();
  });
});

describe('alignToPhaseBreak', () => {
  it('produces tSec relative to phase break', () => {
    const samples = [
      s({timestamp: 1080, phase: 'baseline', co2Ppm: 400}),
      s({timestamp: 1100, phase: 'burst', co2Ppm: 450}),
      s({timestamp: 1130, phase: 'burst', co2Ppm: 500}),
    ];
    const aligned = alignToPhaseBreak(samples, 1100, 'co2');
    expect(aligned).toEqual([
      {tSec: -20, value: 400},
      {tSec: 0, value: 450},
      {tSec: 30, value: 500},
    ]);
  });

  it('reads the requested measurement field', () => {
    const samples = [s({timestamp: 1100, phase: 'burst', tempC: 22.5})];
    expect(alignToPhaseBreak(samples, 1100, 'temp')).toEqual([{tSec: 0, value: 22.5}]);
    const hum = [s({timestamp: 1100, phase: 'burst', humidityPct: 71})];
    expect(alignToPhaseBreak(hum, 1100, 'humidity')).toEqual([{tSec: 0, value: 71}]);
    const pres = [s({timestamp: 1100, phase: 'burst', pressureHpa: 998})];
    expect(alignToPhaseBreak(pres, 1100, 'pressure')).toEqual([{tSec: 0, value: 998}]);
  });

  it('filters out isBleGap samples', () => {
    const samples = [
      s({timestamp: 1100, phase: 'burst', co2Ppm: 450}),
      s({timestamp: 1110, phase: 'burst', co2Ppm: 9999, isBleGap: true, flags: 0x08}),
      s({timestamp: 1120, phase: 'burst', co2Ppm: 460}),
    ];
    const aligned = alignToPhaseBreak(samples, 1100, 'co2');
    expect(aligned.map(p => p.value)).toEqual([450, 460]);
  });

  it('co2 measurement drops RESET_GAP (0x20) samples', () => {
    const samples = [
      s({timestamp: 1100, phase: 'burst', co2Ppm: 450}),
      s({timestamp: 1110, phase: 'burst', co2Ppm: 0, flags: 0x20}),
      s({timestamp: 1120, phase: 'burst', co2Ppm: 460}),
    ];
    const aligned = alignToPhaseBreak(samples, 1100, 'co2');
    expect(aligned.map(p => p.value)).toEqual([450, 460]);
  });

  it('co2 measurement drops RANGE_ERROR (0x04) samples', () => {
    const samples = [
      s({timestamp: 1100, phase: 'burst', co2Ppm: 450}),
      s({timestamp: 1110, phase: 'burst', co2Ppm: 0, flags: 0x04}),
      s({timestamp: 1120, phase: 'burst', co2Ppm: 460}),
    ];
    const aligned = alignToPhaseBreak(samples, 1100, 'co2');
    expect(aligned.map(p => p.value)).toEqual([450, 460]);
  });

  it('co2 measurement drops LID_UNEXPECTED (0x10) samples', () => {
    const samples = [
      s({timestamp: 1100, phase: 'burst', co2Ppm: 450}),
      s({timestamp: 1110, phase: 'burst', co2Ppm: 0, flags: 0x10}),
      s({timestamp: 1120, phase: 'burst', co2Ppm: 460}),
    ];
    const aligned = alignToPhaseBreak(samples, 1100, 'co2');
    expect(aligned.map(p => p.value)).toEqual([450, 460]);
  });

  it('temp measurement drops RESET_GAP (0x20) but keeps LID_UNEXPECTED (0x10)', () => {
    const samples = [
      s({timestamp: 1100, phase: 'burst', tempC: 20}),
      s({timestamp: 1110, phase: 'burst', tempC: 21, flags: 0x10}),
      s({timestamp: 1120, phase: 'burst', tempC: 0, flags: 0x20}),
      s({timestamp: 1130, phase: 'burst', tempC: 22}),
    ];
    const aligned = alignToPhaseBreak(samples, 1100, 'temp');
    expect(aligned.map(p => p.value)).toEqual([20, 21, 22]);
  });

  it('BLE_GAP (0x08) is dropped for all measurements', () => {
    const co2Samples = [
      s({timestamp: 1100, phase: 'burst', co2Ppm: 450}),
      s({timestamp: 1110, phase: 'burst', co2Ppm: 0, isBleGap: true, flags: 0x08}),
    ];
    expect(alignToPhaseBreak(co2Samples, 1100, 'co2').map(p => p.value)).toEqual([450]);

    const tempSamples = [
      s({timestamp: 1100, phase: 'burst', tempC: 20}),
      s({timestamp: 1110, phase: 'burst', tempC: 0, isBleGap: true, flags: 0x08}),
    ];
    expect(alignToPhaseBreak(tempSamples, 1100, 'temp').map(p => p.value)).toEqual([20]);
  });

  it('flags=0 sample is kept for all measurements', () => {
    const co2Samples = [s({timestamp: 1100, phase: 'burst', co2Ppm: 400, flags: 0})];
    expect(alignToPhaseBreak(co2Samples, 1100, 'co2').map(p => p.value)).toEqual([400]);

    const tempSamples = [s({timestamp: 1100, phase: 'burst', tempC: 20, flags: 0})];
    expect(alignToPhaseBreak(tempSamples, 1100, 'temp').map(p => p.value)).toEqual([20]);
  });

  it('ENV_ERROR (0x02) drops temp sample but keeps co2 sample', () => {
    const samples = [
      s({timestamp: 1100, phase: 'burst', co2Ppm: 450, tempC: 20}),
      s({timestamp: 1110, phase: 'burst', co2Ppm: 460, tempC: 0, flags: 0x02}),
      s({timestamp: 1120, phase: 'burst', co2Ppm: 470, tempC: 21}),
    ];
    expect(alignToPhaseBreak(samples, 1100, 'co2').map(p => p.value)).toEqual([450, 460, 470]);
    expect(alignToPhaseBreak(samples, 1100, 'temp').map(p => p.value)).toEqual([20, 21]);
  });
});

describe('binAndAggregate', () => {
  it('returns empty array for no aligned points', () => {
    expect(binAndAggregate([], 5)).toEqual([]);
  });

  it('bins by integer multiples of binSec, computes median + IQR per bin', () => {
    // 4 cycles, all sampled at tSec=0 with values 10, 20, 30, 40.
    // Expect median=25, q25=17.5, q75=32.5 (linear interpolation),
    // OR median=25, q25=15, q75=35 (lower/upper half split). We'll require the
    // simple "midpoint of lower/upper halves" definition for stability.
    const aligned = [
      [{tSec: 0, value: 10}],
      [{tSec: 0, value: 20}],
      [{tSec: 0, value: 30}],
      [{tSec: 0, value: 40}],
    ];
    const bins = binAndAggregate(aligned, 5);
    expect(bins.length).toBe(1);
    expect(bins[0].tSec).toBe(0);
    expect(bins[0].count).toBe(4);
    expect(bins[0].median).toBe(25);
    expect(bins[0].q25).toBe(15);
    expect(bins[0].q75).toBe(35);
  });

  it('places samples in the nearest 5-second bin', () => {
    const aligned = [
      [{tSec: -2, value: 10}, {tSec: 3, value: 20}, {tSec: 8, value: 30}],
    ];
    const bins = binAndAggregate(aligned, 5);
    // tSec=-2 → bin 0; tSec=3 → bin 5 (since 3 rounds to 5? use floor-with-half: nearest)
    // Using "round to nearest multiple": -2 → 0, 3 → 5, 8 → 10.
    expect(bins.map(b => b.tSec).sort((a, b) => a - b)).toEqual([0, 5, 10]);
  });

  it('produces single-cycle bins where IQR collapses to the value (q25=q75=median)', () => {
    const aligned = [[{tSec: 0, value: 42}]];
    const bins = binAndAggregate(aligned, 5);
    expect(bins[0]).toEqual({tSec: 0, median: 42, q25: 42, q75: 42, count: 1});
  });

  it('sorts output bins by tSec ascending', () => {
    const aligned = [[{tSec: 10, value: 1}, {tSec: -5, value: 2}, {tSec: 0, value: 3}]];
    const bins = binAndAggregate(aligned, 5);
    expect(bins.map(b => b.tSec)).toEqual([-5, 0, 10]);
  });
});
