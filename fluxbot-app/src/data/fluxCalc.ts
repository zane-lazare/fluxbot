import {Sample, FluxResult} from '../models/types';
import {co2TrustFilter, envTrustFilter} from './sampleFilters';

const R_GAS = 8.314; // J/(mol·K)

// Sunrise NDIR ppm readings shift 1.58 % per kPa of deviation from standard
// sea-level pressure. Sensor-side compensation is disabled by firmware
// (Meter Control 0xA5 bit 4, design D2) so the app corrects here.
export const P_REF_KPA = 101.325;
export const PRESSURE_COEFF_PER_KPA = 0.0158;

export function pressureCorrectionFactor(meanPressureHpa: number): number {
  return 1 + PRESSURE_COEFF_PER_KPA * (P_REF_KPA - meanPressureHpa / 10);
}

/**
 * Saturation vapour pressure over water (hPa), Magnus form with the WMO
 * constants (6.112 hPa, 17.62, 243.12 °C).
 */
export function saturationVapourPressureHpa(tempC: number): number {
  return 6.112 * Math.exp((17.62 * tempC) / (243.12 + tempC));
}

/**
 * Water-vapour mole fraction w = e / P from BME280 T, RH and P. RH is clamped
 * to 0..100 % (a reading over 100 % is condensation, not supersaturation).
 * NaN for a non-positive pressure.
 */
export function waterMoleFraction(tempC: number, humidityPct: number, pressureHpa: number): number {
  if (!(pressureHpa > 0)) return NaN;
  const rh = Math.min(100, Math.max(0, humidityPct));
  return ((rh / 100) * saturationVapourPressureHpa(tempC)) / pressureHpa;
}

export interface RegressionResult {
  slope: number;
  intercept: number;
  r2: number;
}

export function linearRegression(x: number[], y: number[]): RegressionResult {
  const n = x.length;
  if (n < 2) return {slope: NaN, intercept: NaN, r2: NaN};

  // Center x on its first value before forming the normal equations.
  // Raw epoch-second timestamps (~1.78e9) squared exceed 2^53, and
  // n*sumX2 - sumX^2 then cancels catastrophically.
  const x0 = x[0];
  let sumX = 0, sumY = 0, sumXY = 0, sumX2 = 0;
  for (let i = 0; i < n; i++) {
    const xc = x[i] - x0;
    sumX += xc;
    sumY += y[i];
    sumXY += xc * y[i];
    sumX2 += xc * xc;
  }

  const denom = n * sumX2 - sumX * sumX;
  if (denom === 0) return {slope: NaN, intercept: NaN, r2: NaN};

  const slope = (n * sumXY - sumX * sumY) / denom;
  const interceptCentered = (sumY - slope * sumX) / n;
  // Map the intercept back to original (uncentered) coordinates.
  const intercept = interceptCentered - slope * x0;

  const meanY = sumY / n;
  let ssTot = 0, ssRes = 0;
  for (let i = 0; i < n; i++) {
    const predicted = slope * (x[i] - x0) + interceptCentered;
    ssRes += (y[i] - predicted) ** 2;
    ssTot += (y[i] - meanY) ** 2;
  }
  const r2 = ssTot === 0 ? 0 : 1 - ssRes / ssTot;

  return {slope, intercept, r2};
}

export interface FluxInput {
  slopePpmSec: number;
  chamberVolumeMl: number;
  chamberAreaCm2: number;
  meanPressureHpa: number;
  meanTempC: number;
  // Water-vapour mole fraction at the start of the burst. With it, the slope
  // must be the dry-CO2 slope and (1 − w₀) turns P/RT into moles of dry air.
  // Omitted (0) means a wet slope and no dilution correction.
  waterMoleFraction0?: number;
}

export function calculateFlux(input: FluxInput): number {
  const volumeM3 = input.chamberVolumeMl * 1e-6;
  const areaM2 = input.chamberAreaCm2 * 1e-4;
  const pressurePa = input.meanPressureHpa * 100;
  const tempK = input.meanTempC + 273.15;
  const dryAir = 1 - (input.waterMoleFraction0 ?? 0);
  // f_P undoes the NDIR reading's pressure dependence; P/RT converts
  // mole fraction to molar concentration. Both are needed.
  const fP = pressureCorrectionFactor(input.meanPressureHpa);
  return input.slopePpmSec * fP * (volumeM3 / areaM2) * ((pressurePa * dryAir) / (R_GAS * tempK));
}

export interface BurstDilution {
  drySlopePpmSec: number; // slope of ppm / (1 − w) over the CO2-trusted samples
  waterMoleFraction0: number; // w at the first CO2-trusted sample
  // Factor the correction applies to flux: drySlope × (1 − w₀) / raw slope.
  // 1 when humidity is constant; null when the raw slope is 0 or not finite.
  factor: number | null;
}

/**
 * Water-vapour dilution of the burst: each CO2-trusted sample becomes dry
 * CO2 = ppm / (1 − w), with w from that sample's own T, RH and P. A sample
 * which is CO2-trusted but not env-trusted (ENV_ERROR) takes T, RH and P from
 * its nearest env-trusted neighbour in time (the earlier one on a tie);
 * humidity moves slowly over a 6 s interval. Null without at least two
 * CO2-trusted samples and one env-trusted sample.
 */
export function burstDilution(burstSamples: Sample[]): BurstDilution | null {
  const co2Trust = burstSamples.filter(co2TrustFilter);
  const envTrust = burstSamples.filter(envTrustFilter);
  if (co2Trust.length < 2 || envTrust.length === 0) return null;

  const nearestEnv = (s: Sample): Sample => {
    if (envTrustFilter(s)) return s;
    let best = envTrust[0];
    for (const e of envTrust) {
      if (Math.abs(e.timestamp - s.timestamp) < Math.abs(best.timestamp - s.timestamp)) best = e;
    }
    return best;
  };

  const timestamps = co2Trust.map(s => s.timestamp);
  const w = co2Trust.map(s => {
    const e = nearestEnv(s);
    return waterMoleFraction(e.tempC, e.humidityPct, e.pressureHpa);
  });
  const dry = co2Trust.map((s, i) => s.co2Ppm / (1 - w[i]));

  const drySlope = linearRegression(timestamps, dry).slope;
  const rawSlope = linearRegression(timestamps, co2Trust.map(s => s.co2Ppm)).slope;
  const w0 = w[0];
  const factor = rawSlope !== 0 && Number.isFinite(rawSlope) && Number.isFinite(drySlope)
    ? (drySlope * (1 - w0)) / rawSlope
    : null;
  return {drySlopePpmSec: drySlope, waterMoleFraction0: w0, factor};
}

/** Mean env-trusted burst pressure → correction factor, null with no trusted sample. */
export function burstPressureCorrection(burstSamples: Sample[]): number | null {
  const envTrust = burstSamples.filter(envTrustFilter);
  if (envTrust.length === 0) return null;
  const mean = envTrust.reduce((s, v) => s + v.pressureHpa, 0) / envTrust.length;
  return pressureCorrectionFactor(mean);
}

/**
 * Chamber geometry used for flux: the device's own geometry only when BOTH
 * volume and area are set, otherwise both settings defaults. Never mixes a
 * device field with a settings field. Same rule as the download path and
 * migration 7.
 */
export function resolveChamberGeometry(
  deviceVolumeMl: number | null | undefined,
  deviceAreaCm2: number | null | undefined,
  defaults: {chamberVolumeMlDefault: number; chamberAreaCm2Default: number},
): {volumeMl: number; areaCm2: number} {
  if (deviceVolumeMl && deviceAreaCm2) {
    return {volumeMl: deviceVolumeMl, areaCm2: deviceAreaCm2};
  }
  return {
    volumeMl: defaults.chamberVolumeMlDefault,
    areaCm2: defaults.chamberAreaCm2Default,
  };
}

export function computeFluxResult(
  burstSamples: Sample[],
  chamberVolumeMl: number,
  chamberAreaCm2: number,
): FluxResult {
  const co2Trust = burstSamples.filter(co2TrustFilter);
  const envTrust = burstSamples.filter(envTrustFilter);

  const timestamps = co2Trust.map(s => s.timestamp);
  const co2Values = co2Trust.map(s => s.co2Ppm);

  const reg = linearRegression(timestamps, co2Values);

  const slopePpmMin = reg.slope * 60;
  const hasGeometry = chamberVolumeMl > 0 && chamberAreaCm2 > 0;

  let flux: number | null = null;
  let pressureCorrection: number | null = null;
  let dilutionCorrection: number | null = null;
  const dilution = hasGeometry && !isNaN(reg.slope) ? burstDilution(burstSamples) : null;
  if (dilution && Number.isFinite(dilution.drySlopePpmSec)) {
    const meanPressureHpa = envTrust.reduce((s, v) => s + v.pressureHpa, 0) / envTrust.length;
    const meanTempC = envTrust.reduce((s, v) => s + v.tempC, 0) / envTrust.length;

    pressureCorrection = pressureCorrectionFactor(meanPressureHpa);
    dilutionCorrection = dilution.factor;
    // Flux comes from the dry-CO2 slope; slope, intercept and r² below stay
    // the raw (wet) fit, which is what the charts draw over raw ppm.
    flux = calculateFlux({
      slopePpmSec: dilution.drySlopePpmSec,
      chamberVolumeMl,
      chamberAreaCm2,
      meanPressureHpa,
      meanTempC,
      waterMoleFraction0: dilution.waterMoleFraction0,
    });
  }

  return {
    flux,
    slope: slopePpmMin,
    slopePpmSec: reg.slope,
    // linearRegression centers time internally (catastrophic-cancellation
    // fix) but already maps the intercept back to uncentered coordinates
    // (intercept = interceptCentered - slope*x0), so this value is directly
    // usable as co2(t) = slopePpmSec*t + intercept with raw epoch-second t.
    intercept: reg.intercept,
    r2: reg.r2,
    chamberVolumeMl: hasGeometry ? chamberVolumeMl : null,
    chamberAreaCm2: hasGeometry ? chamberAreaCm2 : null,
    pressureCorrection,
    dilutionCorrection,
  };
}
