import {
  linearRegression,
  calculateFlux,
  computeFluxResult,
  resolveChamberGeometry,
  pressureCorrectionFactor,
  P_REF_KPA,
  PRESSURE_COEFF_PER_KPA,
  burstPressureCorrection,
  burstDilution,
  saturationVapourPressureHpa,
  waterMoleFraction,
} from '../fluxCalc';
import {
  Sample,
  SAMPLE_FLAG_CO2_ERROR,
  SAMPLE_FLAG_ENV_ERROR,
  SAMPLE_FLAG_RANGE_ERROR,
  SAMPLE_FLAG_BLE_GAP,
} from '../../models/types';

describe('linearRegression', () => {
  it('returns zero slope for constant values', () => {
    const x = [0, 1, 2, 3, 4];
    const y = [400, 400, 400, 400, 400];
    const result = linearRegression(x, y);
    expect(result.slope).toBeCloseTo(0, 10);
    expect(result.intercept).toBeCloseTo(400, 5);
    expect(result.r2).toBeCloseTo(0, 10);
  });

  it('returns perfect fit for exact linear data', () => {
    const x = [0, 60, 120, 180, 240];
    const y = [400, 410, 420, 430, 440];
    const result = linearRegression(x, y);
    expect(result.slope).toBeCloseTo(1 / 6, 10);
    expect(result.r2).toBeCloseTo(1.0, 10);
  });

  it('handles two-point regression', () => {
    const x = [0, 60];
    const y = [400, 430];
    const result = linearRegression(x, y);
    expect(result.slope).toBeCloseTo(0.5, 10);
    expect(result.r2).toBeCloseTo(1.0, 10);
  });

  it('returns NaN for single point', () => {
    const result = linearRegression([0], [400]);
    expect(result.slope).toBeNaN();
    expect(result.r2).toBeNaN();
  });

  it('returns NaN for empty arrays', () => {
    const result = linearRegression([], []);
    expect(result.slope).toBeNaN();
    expect(result.r2).toBeNaN();
  });

  it('computes R² correctly for noisy data', () => {
    const x = [0, 60, 120, 180, 240];
    const y = [401, 432, 458, 491, 522];
    const result = linearRegression(x, y);
    expect(result.slope).toBeCloseTo(0.5, 0);
    expect(result.r2).toBeGreaterThan(0.99);
    expect(result.r2).toBeLessThanOrEqual(1.0);
  });
});

describe('calculateFlux', () => {
  it('calculates flux from known values', () => {
    // slope=0.5 ppm/s, V=5000mL, A=314cm², P=1013.2hPa, T=22.5°C
    // flux = 0.5 × (0.005/0.0314) × (101320/(8.314×295.65)) ≈ 3.28
    const flux = calculateFlux({
      slopePpmSec: 0.5,
      chamberVolumeMl: 5000,
      chamberAreaCm2: 314,
      meanPressureHpa: 1013.2,
      meanTempC: 22.5,
    });
    expect(flux).toBeCloseTo(3.283, 1);
  });

  it('returns zero flux for zero slope', () => {
    const flux = calculateFlux({
      slopePpmSec: 0,
      chamberVolumeMl: 5000,
      chamberAreaCm2: 314,
      meanPressureHpa: 1013.2,
      meanTempC: 22.5,
    });
    expect(flux).toBeCloseTo(0, 10);
  });

  it('handles negative slope (CO₂ uptake)', () => {
    const flux = calculateFlux({
      slopePpmSec: -0.2,
      chamberVolumeMl: 5000,
      chamberAreaCm2: 314,
      meanPressureHpa: 1013.2,
      meanTempC: 22.5,
    });
    expect(flux).toBeLessThan(0);
  });

  it('scales linearly with volume', () => {
    const base = {slopePpmSec: 0.5, chamberAreaCm2: 314, meanPressureHpa: 1013.2, meanTempC: 22.5};
    const flux1 = calculateFlux({...base, chamberVolumeMl: 5000});
    const flux2 = calculateFlux({...base, chamberVolumeMl: 10000});
    expect(flux2 / flux1).toBeCloseTo(2.0, 5);
  });

  it('applies the pressure correction: 1000 m site reads ~18 % higher than the gas-law term alone', () => {
    // slope 0.5 ppm/s, V 5000 mL, A 314 cm², P 898.75 hPa (1000 m ISA), T 20 °C
    // gas-law only: 0.5 × (0.005/0.0314) × (89875/(8.314×293.15)) = 2.936
    // × f_P 1.1809 = 3.467
    const flux = calculateFlux({
      slopePpmSec: 0.5,
      chamberVolumeMl: 5000,
      chamberAreaCm2: 314,
      meanPressureHpa: 898.75,
      meanTempC: 20,
    });
    expect(flux).toBeCloseTo(3.467, 2);
    expect(flux / 2.936).toBeCloseTo(1.181, 2);
  });

  it('is unchanged at exactly 1013.25 hPa', () => {
    const flux = calculateFlux({
      slopePpmSec: 0.5, chamberVolumeMl: 5000, chamberAreaCm2: 314,
      meanPressureHpa: 1013.25, meanTempC: 22.5,
    });
    // 0.5 × (0.005/0.0314) × (101325/(8.314×295.65))
    expect(flux).toBeCloseTo(3.2823, 3);
  });
});

describe('computeFluxResult', () => {
  const makeSample = (timestamp: number, co2: number): Sample => ({
    timestamp,
    co2Ppm: co2,
    tempC: 22.5,
    humidityPct: 65.0,
    pressureHpa: 1013.2,
    flags: 0x00,
    isValid: true,
    isBleGap: false,
  });

  it('computes flux result from burst samples with geometry', () => {
    const burst = [
      makeSample(1000, 400),
      makeSample(1060, 410),
      makeSample(1120, 420),
      makeSample(1180, 430),
      makeSample(1240, 440),
    ];
    const result = computeFluxResult(burst, 5000, 314);
    expect(result.slope).toBeCloseTo(10.0, 1);
    expect(result.slopePpmSec).toBeCloseTo(1 / 6, 3);
    expect(result.r2).toBeCloseTo(1.0, 5);
    expect(result.flux).not.toBeNull();
    expect(result.flux!).toBeGreaterThan(0);
    expect(result.chamberVolumeMl).toBe(5000);
    expect(result.chamberAreaCm2).toBe(314);
  });

  it('returns null flux when geometry is zero', () => {
    const burst = [
      makeSample(1000, 400),
      makeSample(1060, 410),
    ];
    const result = computeFluxResult(burst, 0, 0);
    expect(result.flux).toBeNull();
    expect(result.slope).toBeCloseTo(10.0, 1);
  });

  it('drops samples with CO2_ERROR from regression', () => {
    const burst = [
      makeSample(1000, 400),
      {...makeSample(1060, 0), isValid: false, flags: SAMPLE_FLAG_CO2_ERROR},
      makeSample(1120, 420),
    ];
    const result = computeFluxResult(burst, 5000, 314);
    expect(result.slope).toBeCloseTo(10.0, 1);
    expect(result.r2).toBeCloseTo(1.0, 5);
  });

  it('drops samples with RANGE_ERROR from regression (CO2 out of range)', () => {
    const burst = [
      makeSample(1000, 400),
      {...makeSample(1060, 99999), isValid: false, flags: SAMPLE_FLAG_RANGE_ERROR},
      makeSample(1120, 420),
    ];
    const result = computeFluxResult(burst, 5000, 314);
    expect(result.slope).toBeCloseTo(10.0, 1);
  });

  it('keeps ENV_ERROR-only samples in regression (CO2 still valid)', () => {
    const burst = [
      makeSample(1000, 400),
      {...makeSample(1060, 410), isValid: false, flags: SAMPLE_FLAG_ENV_ERROR},
      makeSample(1120, 420),
      makeSample(1180, 430),
    ];
    const result = computeFluxResult(burst, 5000, 314);
    expect(result.slope).toBeCloseTo(10.0, 1);
    expect(result.r2).toBeCloseTo(1.0, 5);
    expect(result.flux).not.toBeNull();
  });

  it('returns slope but null flux when every sample has ENV_ERROR', () => {
    const burst = [
      {...makeSample(1000, 400), isValid: false, flags: SAMPLE_FLAG_ENV_ERROR},
      {...makeSample(1060, 410), isValid: false, flags: SAMPLE_FLAG_ENV_ERROR},
      {...makeSample(1120, 420), isValid: false, flags: SAMPLE_FLAG_ENV_ERROR},
    ];
    const result = computeFluxResult(burst, 5000, 314);
    expect(result.slope).toBeCloseTo(10.0, 1);
    expect(result.flux).toBeNull();
  });

  it('drops samples with combined CO2_ERROR and ENV_ERROR from both sets', () => {
    const burst = [
      makeSample(1000, 400),
      {
        ...makeSample(1060, 0),
        isValid: false,
        flags: SAMPLE_FLAG_CO2_ERROR | SAMPLE_FLAG_ENV_ERROR,
      },
      makeSample(1120, 420),
    ];
    const result = computeFluxResult(burst, 5000, 314);
    expect(result.slope).toBeCloseTo(10.0, 1);
    expect(result.flux).not.toBeNull();
  });

  it('excludes BLE gap samples from regression', () => {
    const burst = [
      makeSample(1000, 400),
      {...makeSample(1060, 0), isValid: false, isBleGap: true, flags: SAMPLE_FLAG_BLE_GAP},
      makeSample(1120, 420),
    ];
    const result = computeFluxResult(burst, 5000, 314);
    expect(result.slope).toBeCloseTo(10.0, 1);
    expect(result.r2).toBeCloseTo(1.0, 5);
  });

  it('returns NaN slope for single valid sample', () => {
    const burst = [makeSample(1000, 400)];
    const result = computeFluxResult(burst, 5000, 314);
    expect(result.slope).toBeNaN();
    expect(result.flux).toBeNull();
    expect(result.intercept).toBeNaN();
  });

  it('returns an intercept usable in raw timestamp coordinates', () => {
    // co2(t) = slopePpmSec * t + intercept must reproduce the data with the
    // ORIGINAL epoch-second timestamps — that is the coordinate system the
    // charts draw in.
    const t0 = 1786000000; // ~2026 epoch seconds
    const burst = [0, 60, 120, 180, 240].map(dt =>
      makeSample(t0 + dt, 400 + dt / 6),
    );
    const result = computeFluxResult(burst, 5000, 314);
    expect(result.slopePpmSec * t0 + result.intercept).toBeCloseTo(400, 3);
    expect(result.slopePpmSec * (t0 + 240) + result.intercept).toBeCloseTo(440, 3);
  });

  it('fits through trusted samples when the first burst sample is flagged', () => {
    // Regression-overlay bug: charts used to anchor the fit line at
    // the FIRST burst sample, so a flagged first sample (co2=0) dragged the
    // overlay through garbage. The fitted line must ignore it entirely.
    const t0 = 1786000000;
    const burst = [
      {...makeSample(t0, 0), isValid: false, flags: SAMPLE_FLAG_CO2_ERROR},
      makeSample(t0 + 60, 410),
      makeSample(t0 + 120, 420),
      makeSample(t0 + 180, 430),
    ];
    const result = computeFluxResult(burst, 5000, 314);
    expect(result.slope).toBeCloseTo(10.0, 1);
    // Evaluated at the flagged sample's timestamp the line extrapolates the
    // trusted fit (≈400 ppm) — it is NOT dragged toward the flagged co2=0.
    expect(result.slopePpmSec * t0 + result.intercept).toBeCloseTo(400, 1);
  });
});

describe('linearRegression with epoch-second timestamps', () => {
  it('recovers an exact slope from realistic epoch timestamps', () => {
    const t0 = 1786000000; // ~2026 epoch seconds
    const x = Array.from({length: 20}, (_, i) => t0 + i * 5);
    const y = x.map(t => 400 + 0.5 * (t - t0)); // exact slope 0.5 ppm/s
    const reg = linearRegression(x, y);
    expect(reg.slope).toBeCloseTo(0.5, 6);
    expect(reg.r2).toBeCloseTo(1, 6);
  });

  it('keeps the intercept in original coordinates', () => {
    const t0 = 1786000000;
    const x = [t0, t0 + 10, t0 + 20, t0 + 30];
    const y = [400, 405, 410, 415]; // slope 0.5, passes through (t0, 400)
    const reg = linearRegression(x, y);
    // y = intercept + slope * x  must hold with the ORIGINAL x values
    expect(reg.intercept + reg.slope * x[0]).toBeCloseTo(400, 3);
  });

  it('matches small-x results after centering (regression guard)', () => {
    const xSmall = [0, 5, 10, 15, 20];
    const y = [410, 412, 418, 421, 425];
    const small = linearRegression(xSmall, y);
    const t0 = 1786000000;
    const big = linearRegression(xSmall.map(v => v + t0), y);
    expect(big.slope).toBeCloseTo(small.slope, 9);
    expect(big.r2).toBeCloseTo(small.r2, 9);
  });
});

describe('resolveChamberGeometry', () => {
  const defaults = {chamberVolumeMlDefault: 5000, chamberAreaCm2Default: 314};
  it('uses device geometry when both fields are set', () => {
    expect(resolveChamberGeometry(4000, 200, defaults)).toEqual({volumeMl: 4000, areaCm2: 200});
  });
  it('uses both defaults when only one device field is set (never mixes)', () => {
    expect(resolveChamberGeometry(4000, null, defaults)).toEqual({volumeMl: 5000, areaCm2: 314});
    expect(resolveChamberGeometry(null, 200, defaults)).toEqual({volumeMl: 5000, areaCm2: 314});
    expect(resolveChamberGeometry(0, 200, defaults)).toEqual({volumeMl: 5000, areaCm2: 314});
  });
});

describe('pressureCorrectionFactor', () => {
  it('is exactly 1 at standard sea-level pressure', () => {
    expect(pressureCorrectionFactor(1013.25)).toBe(1);
  });
  it('scales up below MSLP: 1000 m ISA (898.75 hPa) reads ~18 % higher', () => {
    expect(pressureCorrectionFactor(898.75)).toBeCloseTo(1.1809, 4);
  });
  it('scales down above MSLP', () => {
    expect(pressureCorrectionFactor(1030)).toBeCloseTo(1 - 0.0158 * 1.675, 6);
  });
  it('exposes the documented coefficient and reference', () => {
    expect(P_REF_KPA).toBe(101.325);
    expect(PRESSURE_COEFF_PER_KPA).toBe(0.0158);
  });
});

describe('computeFluxResult pressure correction', () => {
  const mk = (i: number, pressureHpa: number, flags = 0): Sample => ({
    timestamp: 1786000000 + i * 6, co2Ppm: 400 + i * 12, tempC: 20,
    humidityPct: 50, pressureHpa, flags, isValid: flags === 0,
    isBleGap: (flags & 0x08) !== 0, phase: 'burst',
  });

  it('reports the factor and leaves slope and r² raw', () => {
    const burst = Array.from({length: 10}, (_, i) => mk(i, 898.75));
    const r = computeFluxResult(burst, 5000, 314);
    expect(r.pressureCorrection).toBeCloseTo(1.1809, 4);
    expect(r.slope).toBeCloseTo(120, 6);      // 2 ppm/s raw, not scaled
    expect(r.r2).toBeCloseTo(1, 9);
    expect(r.flux).toBeCloseTo(calculateFlux({
      slopePpmSec: 2, chamberVolumeMl: 5000, chamberAreaCm2: 314,
      meanPressureHpa: 898.75, meanTempC: 20,
    }), 9);
  });

  it('takes the mean over env-trusted samples only', () => {
    const burst = Array.from({length: 10}, (_, i) => mk(i, 898.75));
    burst[3] = mk(3, 0, 0x02); // ENV_ERROR: CO2 valid, pressure garbage
    const r = computeFluxResult(burst, 5000, 314);
    expect(r.pressureCorrection).toBeCloseTo(1.1809, 4);
  });

  it('is null when flux is null', () => {
    const burst = Array.from({length: 10}, (_, i) => mk(i, 898.75, 0x02));
    const r = computeFluxResult(burst, 5000, 314);
    expect(r.flux).toBeNull();
    expect(r.pressureCorrection).toBeNull();
  });

  it('burstPressureCorrection matches the factor computeFluxResult used', () => {
    const burst = Array.from({length: 10}, (_, i) => mk(i, 898.75));
    expect(burstPressureCorrection(burst)).toBeCloseTo(1.1809, 4);
    expect(burstPressureCorrection([])).toBeNull();
  });
});

describe('water-vapour dilution correction', () => {
  // Hand calculation (20 °C, 1013.25 hPa, V 5000 mL, A 314 cm²):
  //   e_s(20 °C) = 6.112 exp(17.62·20 / 263.12) = 23.326 hPa
  //   w at 60 % RH = 0.6 × 23.326 / 1013.25 = 0.013813; at 90 % = 0.020719
  // The burst is built so DRY CO2 rises exactly 0.1 ppm/s (450 → 510 ppm over
  // 600 s) while RH climbs 60 → 90 %; raw ppm = dry × (1 − w).
  //   flux = 0.1 × (0.005 / 0.0314) × (101325 / (8.314 × 293.15)) × (1 − 0.013813)
  //        = 0.1 × 0.159236 × 41.5741 × 0.986187 = 0.65285 µmol m⁻² s⁻¹
  // Uncorrected (raw slope 0.092748 ppm/s, no (1 − w₀)) = 0.61399, so the
  // correction is × 1.0633.
  const T = 20;
  const P = 1013.25;
  const wOf = (rh: number) => (rh / 100) * saturationVapourPressureHpa(T) / P;
  const mk = (i: number, overrides: Partial<Sample> = {}): Sample => {
    const t = i * 6;
    const rh = 60 + (30 * t) / 600;
    const dry = 450 + 0.1 * t;
    return {
      timestamp: 1786000000 + t, co2Ppm: dry * (1 - wOf(rh)), tempC: T,
      humidityPct: rh, pressureHpa: P, flags: 0, isValid: true,
      isBleGap: false, phase: 'burst', ...overrides,
    };
  };
  const burst = () => Array.from({length: 101}, (_, i) => mk(i));

  it('saturation vapour pressure and mole fraction match the hand values', () => {
    expect(saturationVapourPressureHpa(20)).toBeCloseTo(23.326, 3);
    expect(waterMoleFraction(20, 60, 1013.25)).toBeCloseTo(0.013813, 6);
    expect(waterMoleFraction(20, 90, 1013.25)).toBeCloseTo(0.020719, 6);
  });

  it('clamps RH to 0..100 % and gives NaN for a non-positive pressure', () => {
    expect(waterMoleFraction(20, 104, 1013.25)).toBe(waterMoleFraction(20, 100, 1013.25));
    expect(waterMoleFraction(20, -2, 1013.25)).toBe(0);
    expect(waterMoleFraction(20, 50, 0)).toBeNaN();
  });

  it('computes flux from the dry slope with moles of dry air (hand calculation)', () => {
    const r = computeFluxResult(burst(), 5000, 314);
    expect(r.flux).toBeCloseTo(0.65285, 4);
    expect(r.dilutionCorrection).toBeCloseTo(1.0633, 4);
    expect(r.pressureCorrection).toBeCloseTo(1, 9);
  });

  it('leaves slope and r² as the raw fit', () => {
    const r = computeFluxResult(burst(), 5000, 314);
    expect(r.slopePpmSec).toBeCloseTo(0.092748, 5);
    expect(r.slope).toBeCloseTo(0.092748 * 60, 3);
  });

  it('is exactly 1 at constant humidity', () => {
    const flat = Array.from({length: 20}, (_, i) =>
      mk(i, {humidityPct: 70, co2Ppm: 450 + i * 3}));
    const r = computeFluxResult(flat, 5000, 314);
    expect(r.dilutionCorrection).toBeCloseTo(1, 12);
    expect(r.flux).toBeCloseTo(calculateFlux({
      slopePpmSec: 0.5, chamberVolumeMl: 5000, chamberAreaCm2: 314,
      meanPressureHpa: P, meanTempC: T,
    }), 9);
  });

  it('gives a CO2-trusted ENV_ERROR sample its nearest env-trusted neighbour', () => {
    const b = burst();
    // BME280 read failed: CO2 still valid, T/RH/P garbage.
    b[50] = mk(50, {tempC: 0, humidityPct: 0, pressureHpa: 0, flags: SAMPLE_FLAG_ENV_ERROR});
    const r = computeFluxResult(b, 5000, 314);
    // Neighbour's w differs from the true w by one 6 s step: under 0.1 %.
    expect(Math.abs(r.flux! / 0.65285 - 1)).toBeLessThan(1e-3);
    const d = burstDilution(b)!;
    expect(Number.isFinite(d.drySlopePpmSec)).toBe(true);
  });

  it('takes w₀ from a neighbour when the first CO2-trusted sample has ENV_ERROR', () => {
    const b = burst();
    b[0] = mk(0, {humidityPct: 0, pressureHpa: 0, flags: SAMPLE_FLAG_ENV_ERROR});
    const d = burstDilution(b)!;
    expect(d.waterMoleFraction0).toBeCloseTo(wOf(60 + 30 * 6 / 600), 9);
  });

  it('ignores samples which are not CO2-trusted', () => {
    const b = burst();
    b[10] = mk(10, {co2Ppm: 0, flags: SAMPLE_FLAG_RANGE_ERROR});
    const r = computeFluxResult(b, 5000, 314);
    expect(r.flux).toBeCloseTo(0.65285, 4);
  });

  it('is null with no env-trusted sample, and flux stays null', () => {
    const b = burst().map(s => ({...s, flags: SAMPLE_FLAG_ENV_ERROR}));
    expect(burstDilution(b)).toBeNull();
    const r = computeFluxResult(b, 5000, 314);
    expect(r.flux).toBeNull();
    expect(r.dilutionCorrection).toBeNull();
  });

  it('has a null factor for a zero raw slope but still computes flux', () => {
    const flat = Array.from({length: 10}, (_, i) => mk(i, {humidityPct: 70, co2Ppm: 450}));
    const r = computeFluxResult(flat, 5000, 314);
    expect(r.flux).toBeCloseTo(0, 12);
    expect(r.dilutionCorrection).toBeNull();
  });
});
